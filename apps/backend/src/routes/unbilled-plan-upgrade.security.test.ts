import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import type { FetchLike } from '../lib/mercadopago';
import { CRM_PLANS, ECOMMERCE_PLANS, quote, type QuoteItemInput } from '../platform/plans';
import { getAiReplyQueue } from '../queues/ai-reply';
import { processAiReplyJob } from '../workers/ai-reply.worker';

/**
 * Un administrador de una empresa con la suscripción ya autorizada puede pedir
 * un plan más caro y asientos extra. El cambio le pide a Mercado Pago el nuevo
 * monto para el próximo débito y, en el mismo pedido, graba el plan, los
 * asientos y el plan de cada producto. Cancelar solo marca el fin de período:
 * no vuelve al plan cobrado, y el sync no compara el último pago aprobado con
 * ese plan. Estos tests fallan mientras ese plan y esos asientos queden
 * habilitados sin un pago aprobado por el total cotizado.
 *
 * Requieren DATABASE_URL y REDIS_URL.
 */

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';
process.env.MP_PLATFORM_ACCESS_TOKEN = 'TEST-MP-PLATFORM-TOKEN';
process.env.PUBLIC_APP_URL = 'https://app.kora.test';

const originalConsoleInfo = console.info.bind(console);
console.info = (...args: unknown[]) => {
  const text = args.map((part) => String(part)).join(' ');
  if (text.includes('Mail de plataforma') || text.includes('Contraseña temporal')) {
    return;
  }
  originalConsoleInfo(...args);
};

const PERIOD_END = '2027-06-01T00:00:00.000Z';
const PAID_AT = '2026-12-01T15:00:00.000Z';
const LATER_PAID_AT = '2026-12-11T15:00:00.000Z';

const INICIAL: QuoteItemInput[] = [{ product: 'crm', plan: 'inicial' }];
const ESCALA: QuoteItemInput[] = [{ product: 'crm', plan: 'escala' }];
const PAID_AGENTS = CRM_PLANS.inicial.limits.agents!;
const PAID_AI = CRM_PLANS.inicial.limits.aiConversations!;
const ESCALA_AGENTS = CRM_PLANS.escala.limits.agents!;
const ESCALA_AI = CRM_PLANS.escala.limits.aiConversations!;
const EXTRA_SEATS = 20;
const BASICO_PRODUCTS = ECOMMERCE_PLANS.basico.limits.products!;

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function uniqueEmail(prefix: string): string {
  const slug = prefix
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
  return `${unique(slug || 'user')}@example.com`;
}

function tenantIdFromToken(token: string): string {
  const payload = token.split('.')[1];
  assert.ok(payload);
  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    tenantId?: string;
  };
  assert.equal(typeof parsed.tenantId, 'string');
  return parsed.tenantId!;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface MpPayment {
  id: string;
  status: string;
  amount: number;
  date: string;
}

interface PreapprovalPut {
  amount?: number;
  status?: string;
}

interface MpState {
  preapprovalId: string;
  status: string;
  amount: number;
  nextPaymentDate: string;
  payments: MpPayment[];
  puts: PreapprovalPut[];
}

/**
 * Stand-in HTTP de Mercado Pago, con la forma que leen createPreapproval,
 * getPreapproval, updatePreapproval y searchAuthorizedPayments. Un PUT de
 * monto cambia el débito futuro y no agrega un pago. Los pagos solo aparecen
 * si el test los carga.
 */
function mpFetch(state: MpState): FetchLike {
  return async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const target = String(url);
    if (method === 'POST' && target.endsWith('/preapproval')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        auto_recurring?: { transaction_amount?: number };
      };
      const amount = body.auto_recurring?.transaction_amount;
      assert.equal(typeof amount, 'number');
      state.amount = amount!;
      state.status = 'pending';
      return jsonResponse(201, {
        id: state.preapprovalId,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        status: 'pending',
        next_payment_date: state.nextPaymentDate,
        auto_recurring: { transaction_amount: state.amount, currency_id: 'ARS' },
      });
    }
    if (method === 'GET' && target.includes('/preapproval/')) {
      return jsonResponse(200, {
        id: state.preapprovalId,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        next_payment_date: state.nextPaymentDate,
        auto_recurring: { transaction_amount: state.amount, currency_id: 'ARS' },
      });
    }
    if (method === 'PUT' && target.includes('/preapproval/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        status?: string;
        auto_recurring?: { transaction_amount?: number };
      };
      const recorded: PreapprovalPut = {};
      if (typeof body.status === 'string') {
        state.status = body.status;
        recorded.status = body.status;
      }
      if (typeof body.auto_recurring?.transaction_amount === 'number') {
        state.amount = body.auto_recurring.transaction_amount;
        recorded.amount = body.auto_recurring.transaction_amount;
      }
      state.puts.push(recorded);
      return jsonResponse(200, {
        id: state.preapprovalId,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        next_payment_date: state.nextPaymentDate,
        auto_recurring: { transaction_amount: state.amount, currency_id: 'ARS' },
      });
    }
    if (method === 'GET' && target.includes('/authorized_payments/search')) {
      return jsonResponse(200, {
        results: state.payments.map((payment) => ({
          id: payment.id,
          status: payment.status,
          transaction_amount: payment.amount,
          date_created: payment.date,
        })),
      });
    }
    return jsonResponse(404, { message: `unexpected ${method} ${target}` });
  };
}

function newState(): MpState {
  return {
    preapprovalId: unique('pre'),
    status: 'pending',
    amount: 0,
    nextPaymentDate: PERIOD_END,
    payments: [],
    puts: [],
  };
}

async function buildTestApp(fetchImpl: FetchLike): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({
    jwtSecret: process.env.JWT_SECRET!,
    logger: false,
    mercadoPagoFetch: fetchImpl,
  });
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = uniqueEmail('admin');
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      companyName,
      name: 'Admin',
      email,
      password: 'Sup3rSecret123',
      acceptedTerms: true,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const token = res.json<{ token: string }>().token;
  return { token, email, tenantId: tenantIdFromToken(token) };
}

async function enableEcommerce(tenantId: string): Promise<void> {
  await prisma.tenantProduct.create({
    data: {
      tenantId,
      product: 'ecommerce',
      status: 'trialing',
      trialEndsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
    },
  });
}

async function subscribe(app: FastifyInstance, token: string, items: QuoteItemInput[], extraAgents: number) {
  const res = await app.inject({
    method: 'POST',
    url: '/billing/subscribe',
    headers: { authorization: `Bearer ${token}` },
    payload: { items, extraAgents },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.json<{ initPoint: string }>().initPoint, /^https:\/\/www\.mercadopago\.com/);
}

async function webhook(app: FastifyInstance, preapprovalId: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/public/mp/subscription-webhook',
    payload: { type: 'subscription_preapproval', data: { id: preapprovalId } },
  });
  assert.equal(res.statusCode, 200, res.body);
}

async function change(
  app: FastifyInstance,
  token: string,
  items: QuoteItemInput[],
  extraAgents: number,
) {
  const res = await app.inject({
    method: 'POST',
    url: '/billing/change',
    headers: { authorization: `Bearer ${token}` },
    payload: { items, extraAgents },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res;
}

async function cancel(app: FastifyInstance, token: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/billing/cancel',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res;
}

interface Entitlements {
  crmPlan: string | null;
  crmStatus: string;
  ecommercePlan: string | null;
  agentsLimit: number;
  aiConversationsLimit: number;
  productsLimit: number | null;
  extraAgents: number;
  status: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string | null;
}

async function entitlements(app: FastifyInstance, token: string): Promise<Entitlements> {
  const res = await app.inject({
    method: 'GET',
    url: '/billing/status',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json<{
    products: Array<{ product: string; status: string; plan: string | null }>;
    subscription: {
      status: string;
      extraAgents: number;
      cancelAtPeriodEnd: boolean;
      currentPeriodEnd: string | null;
    } | null;
    usage: {
      agentsLimit: number;
      aiConversationsLimit: number;
      productsLimit: number | null;
    };
  }>();
  const crm = body.products.find((product) => product.product === 'crm');
  assert.ok(crm);
  const ecommerce = body.products.find((product) => product.product === 'ecommerce');
  assert.ok(body.subscription);
  return {
    crmPlan: crm.plan,
    crmStatus: crm.status,
    ecommercePlan: ecommerce?.plan ?? null,
    agentsLimit: body.usage.agentsLimit,
    aiConversationsLimit: body.usage.aiConversationsLimit,
    productsLimit: body.usage.productsLimit,
    extraAgents: body.subscription.extraAgents,
    status: body.subscription.status,
    cancelAtPeriodEnd: body.subscription.cancelAtPeriodEnd,
    currentPeriodEnd: body.subscription.currentPeriodEnd,
  };
}

function assertInicialEntitlements(view: Entitlements): void {
  assert.equal(view.agentsLimit, PAID_AGENTS);
  assert.equal(view.aiConversationsLimit, PAID_AI);
  assert.equal(view.extraAgents, 0);
  assert.equal(view.crmPlan, 'inicial');
  assert.equal(view.crmStatus, 'active');
}

/** El segundo invitado supera el cupo de Inicial (el admin ya ocupa un asiento). */
async function assertNoUnpaidSeat(app: FastifyInstance, token: string, tenantId: string) {
  const within = await invite(app, token, 'Dentro del inicial');
  assert.equal(within.res.statusCode, 201, within.res.body);
  const over = await invite(app, token, 'Asiento sin pagar');
  assert.equal(over.res.statusCode, 409, over.res.body);
  assert.equal(over.res.json<{ error: string }>().error, 'plan_limit_reached');
  assert.equal(await prisma.user.findUnique({ where: { email: over.email } }), null);
  assert.equal(
    await prisma.user.count({ where: { tenantId, role: { in: ['admin', 'agent'] } } }),
    PAID_AGENTS,
  );
}

async function invite(app: FastifyInstance, token: string, name: string) {
  const email = uniqueEmail(name);
  const res = await app.inject({
    method: 'POST',
    url: '/team/invite',
    headers: { authorization: `Bearer ${token}` },
    payload: { email, name, role: 'agent' },
  });
  return { res, email };
}

async function payAndAuthorize(state: MpState, amount: number, id: string, date = PAID_AT) {
  state.status = 'authorized';
  state.payments = [{ id, status: 'approved', amount, date }];
}

describe('cambio de plan sin cobro del total cotizado', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await getAiReplyQueue().close();
  });

  async function authorizedInicial(company: string) {
    const state = newState();
    app = await buildTestApp(mpFetch(state));
    const tenant = await registerTenant(app, company);
    const paid = quote({ items: INICIAL, extraAgents: 0 });
    await subscribe(app, tenant.token, INICIAL, 0);
    await payAndAuthorize(state, paid.total, 'pay-inicial');
    await webhook(app, state.preapprovalId);
    const view = await entitlements(app, tenant.token);
    assertInicialEntitlements(view);
    assert.equal(view.status, 'authorized');
    assert.ok(view.currentPeriodEnd);
    assert.ok(new Date(view.currentPeriodEnd).getTime() > Date.now());
    return { state, ...tenant, paidTotal: paid.total };
  }

  it('change no sube el plan ni los asientos mientras el último pago aprobado es el del plan anterior', async () => {
    const { state, token, tenantId } = await authorizedInicial(unique('Change sin cobro'));
    const upgraded = quote({ items: ESCALA, extraAgents: EXTRA_SEATS });
    assert.ok(upgraded.total > state.payments[0]!.amount);

    await change(app!, token, ESCALA, EXTRA_SEATS);
    const amountPut = state.puts.find((put) => put.amount !== undefined);
    assert.equal(amountPut?.amount, upgraded.total);
    assert.deepEqual(
      state.payments.map((payment) => payment.amount),
      [quote({ items: INICIAL, extraAgents: 0 }).total],
    );

    await webhook(app!, state.preapprovalId);
    await assertNoUnpaidSeat(app!, token, tenantId);
    const view = await entitlements(app!, token);
    assert.equal(view.status, 'authorized');
    assertInicialEntitlements(view);
    assert.notEqual(view.agentsLimit, ESCALA_AGENTS + EXTRA_SEATS);
    assert.notEqual(view.aiConversationsLimit, ESCALA_AI);
  });

  it('cancelar después del upgrade deja el cupo del último cobro y el invite no crea asientos de más', async () => {
    const { state, token, tenantId } = await authorizedInicial(unique('Cancel sin cobro'));
    const upgraded = quote({ items: ESCALA, extraAgents: EXTRA_SEATS });

    await change(app!, token, ESCALA, EXTRA_SEATS);
    assert.equal(state.puts.some((put) => put.amount === upgraded.total), true);
    await cancel(app!, token);
    assert.equal(state.status, 'cancelled');
    assert.equal(
      state.payments.some((payment) => payment.status === 'approved' && payment.amount === upgraded.total),
      false,
    );

    await webhook(app!, state.preapprovalId);
    await webhook(app!, state.preapprovalId);
    const view = await entitlements(app!, token);
    assert.equal(view.status, 'cancelled');
    assert.equal(view.cancelAtPeriodEnd, true);
    assert.ok(view.currentPeriodEnd);
    assert.ok(new Date(view.currentPeriodEnd).getTime() > Date.now());
    await assertNoUnpaidSeat(app!, token, tenantId);
    assertInicialEntitlements(view);
  });

  it('subir solo el plan no abre el cupo de IA ni de personas sin un pago por ese total', async () => {
    const planOnly = await authorizedInicial(unique('Solo plan'));
    const escalaOnly = quote({ items: ESCALA, extraAgents: 0 });
    await change(app!, planOnly.token, ESCALA, 0);
    assert.equal(planOnly.state.puts.some((put) => put.amount === escalaOnly.total), true);
    await webhook(app!, planOnly.state.preapprovalId);
    await assertNoUnpaidSeat(app!, planOnly.token, planOnly.tenantId);
    const afterPlan = await entitlements(app!, planOnly.token);
    assertInicialEntitlements(afterPlan);
  });

  it('sumar asientos extra sin cambiar de plan no los habilita sin un pago por ese total', async () => {
    const seatsOnly = await authorizedInicial(unique('Solo asientos'));
    const seatsQuote = quote({ items: INICIAL, extraAgents: EXTRA_SEATS });
    await change(app!, seatsOnly.token, INICIAL, EXTRA_SEATS);
    assert.equal(seatsOnly.state.puts.some((put) => put.amount === seatsQuote.total), true);
    await cancel(app!, seatsOnly.token);
    await webhook(app!, seatsOnly.state.preapprovalId);
    const afterSeats = await entitlements(app!, seatsOnly.token);
    assert.equal(afterSeats.status, 'cancelled');
    assert.ok(afterSeats.currentPeriodEnd);
    assert.ok(new Date(afterSeats.currentPeriodEnd).getTime() > Date.now());
    await assertNoUnpaidSeat(app!, seatsOnly.token, seatsOnly.tenantId);
    assertInicialEntitlements(afterSeats);
  });

  it('el worker de IA sigue en el cupo cobrado y no llama al modelo por el plan sin pagar', async () => {
    const { state, token, tenantId } = await authorizedInicial(unique('Cupo IA impago'));
    await change(app!, token, ESCALA, EXTRA_SEATS);
    await cancel(app!, token);
    await webhook(app!, state.preapprovalId);

    const channel = await prisma.channel.create({
      data: { tenantId, type: 'webchat', status: 'connected', config: {} },
    });
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(3, 0, 0, 0);
    const botAt = new Date(monthStart.getTime() + 60_000);
    const batchTag = unique('cupo');
    await prisma.contact.createMany({
      data: Array.from({ length: PAID_AI }, (_, index) => ({
        tenantId,
        channelId: channel.id,
        externalId: `${batchTag}_${index}`,
        name: `C${index}`,
      })),
    });
    const contacts = await prisma.contact.findMany({
      where: { tenantId, channelId: channel.id, externalId: { startsWith: `${batchTag}_` } },
      select: { id: true },
    });
    assert.equal(contacts.length, PAID_AI);
    await prisma.conversation.createMany({
      data: contacts.map((contact) => ({
        tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'bot' as const,
      })),
    });
    const conversations = await prisma.conversation.findMany({
      where: { tenantId, channelId: channel.id, contactId: { in: contacts.map((contact) => contact.id) } },
      select: { id: true },
    });
    await prisma.message.createMany({
      data: conversations.map((conversation) => ({
        conversationId: conversation.id,
        tenantId,
        direction: 'out' as const,
        sender: 'bot' as const,
        content: 'hola',
        contentType: 'text',
        createdAt: botAt,
      })),
    });

    const contactNew = await prisma.contact.create({
      data: { tenantId, channelId: channel.id, externalId: unique('nueva'), name: 'Nueva' },
    });
    const convNew = await prisma.conversation.create({
      data: { tenantId, channelId: channel.id, contactId: contactNew.id, status: 'bot' },
    });

    let generateCalled = false;
    await processAiReplyJob({ data: { conversationId: convNew.id } } as never, undefined, 'all', {
      generateReply: async () => {
        generateCalled = true;
        return { reply: 'no debería llamarse' };
      },
    });
    assert.equal(generateCalled, false);
    const escalated = await prisma.conversation.findUniqueOrThrow({ where: { id: convNew.id } });
    assert.equal(escalated.status, 'needs_human');
    assert.equal(escalated.escalationReason, 'cupo_ia');
    const view = await entitlements(app!, token);
    assert.equal(view.status, 'cancelled');
    assertInicialEntitlements(view);
  });

  it('el catálogo no pasa al plan Pro si el cambio de e-commerce no tiene un pago por el total nuevo', async () => {
    const state = newState();
    app = await buildTestApp(mpFetch(state));
    const { token, tenantId } = await registerTenant(app, unique('Ecom impago'));
    await enableEcommerce(tenantId);
    const paidItems: QuoteItemInput[] = [
      { product: 'crm', plan: 'inicial' },
      { product: 'ecommerce', plan: 'basico' },
    ];
    const paid = quote({ items: paidItems, extraAgents: 0 });
    await subscribe(app, token, paidItems, 0);
    await payAndAuthorize(state, paid.total, 'pay-combo');
    await webhook(app, state.preapprovalId);

    const nextItems: QuoteItemInput[] = [
      { product: 'crm', plan: 'escala' },
      { product: 'ecommerce', plan: 'pro' },
    ];
    const upgraded = quote({ items: nextItems, extraAgents: EXTRA_SEATS });
    await change(app, token, nextItems, EXTRA_SEATS);
    assert.equal(state.puts.some((put) => put.amount === upgraded.total), true);
    await cancel(app, token);
    await webhook(app, state.preapprovalId);

    const batch = unique('sku');
    await prisma.catalogProduct.createMany({
      data: Array.from({ length: BASICO_PRODUCTS }, (_, index) => ({
        tenantId,
        name: `Producto ${index}`,
        slug: `${batch}-${index}`,
      })),
    });
    const created = await app.inject({
      method: 'POST',
      url: '/store/products',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        name: 'Producto de mas',
        variants: [{ sku: unique('sku-extra'), price: 1000, stock: 1 }],
      },
    });
    assert.equal(created.statusCode, 409, created.body);
    assert.equal(created.json<{ error: string }>().error, 'plan_limit');
    assert.equal(await prisma.catalogProduct.count({ where: { tenantId } }), BASICO_PRODUCTS);
    const view = await entitlements(app, token);
    assert.equal(view.status, 'cancelled');
    assert.equal(view.ecommercePlan, 'basico');
    assert.equal(view.productsLimit, BASICO_PRODUCTS);
    assertInicialEntitlements(view);
  });

  it('un pago aprobado posterior por el total cotizado sí deja el plan y los asientos pedidos', async () => {
    const { state, token } = await authorizedInicial(unique('Cobro que coincide'));
    const upgraded = quote({ items: ESCALA, extraAgents: EXTRA_SEATS });
    await change(app!, token, ESCALA, EXTRA_SEATS);
    state.payments.push({
      id: 'pay-escala',
      status: 'approved',
      amount: upgraded.total,
      date: LATER_PAID_AT,
    });
    state.status = 'authorized';
    await webhook(app!, state.preapprovalId);

    const view = await entitlements(app!, token);
    assert.equal(view.status, 'authorized');
    assert.equal(view.crmPlan, 'escala');
    assert.equal(view.extraAgents, EXTRA_SEATS);
    assert.equal(view.agentsLimit, ESCALA_AGENTS + EXTRA_SEATS);
    assert.equal(view.aiConversationsLimit, ESCALA_AI);

    const within = await invite(app!, token, 'Dentro de escala');
    assert.equal(within.res.statusCode, 201, within.res.body);
    const second = await invite(app!, token, 'Segundo de escala');
    assert.equal(second.res.statusCode, 201, second.res.body);
  });
});
