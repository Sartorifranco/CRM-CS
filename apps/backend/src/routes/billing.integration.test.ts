import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import type { FetchLike } from '../lib/mercadopago';
import { setBillingMpFetch, syncSubscription, runBillingCycle } from '../platform/billing-sync';
import { quote } from '../platform/plans';
import { processAiReplyJob } from '../workers/ai-reply.worker';
import { getAiReplyQueue } from '../queues/ai-reply';
import { TEST_PASSWORD } from '../test-support/passwords';

/**
 * Tests de integración del billing con Mercado Pago (fetch mockeado).
 * Requieren DATABASE_URL (crm-test-pg en el puerto 5433) y REDIS_URL.
 */

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';
process.env.MP_PLATFORM_ACCESS_TOKEN = 'TEST-MP-PLATFORM-TOKEN';
process.env.PUBLIC_APP_URL = 'https://app.kora.test';

// Siempre en el futuro: con una fecha fija la prueba se rompía sola al pasar ese día.
const PERIOD_END = new Date(Math.floor(Date.now() / 86_400_000 + 20) * 86_400_000);

function unique(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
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

function mpFetchFactory(state: {
  preapprovalId: string;
  status: string;
  amount: number;
  payments?: Array<{ id: string; status: string; amount: number; date?: string }>;
  nextPaymentDate?: string;
}): FetchLike {
  return async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.includes('/preapproval') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        auto_recurring?: { transaction_amount?: number };
      };
      assert.equal(body.auto_recurring?.transaction_amount, state.amount);
      return jsonResponse(201, {
        id: state.preapprovalId,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        status: 'pending',
        next_payment_date: state.nextPaymentDate ?? PERIOD_END.toISOString(),
      });
    }
    if (url.includes('/preapproval/') && method === 'GET') {
      return jsonResponse(200, {
        id: state.preapprovalId,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        next_payment_date: state.nextPaymentDate ?? PERIOD_END.toISOString(),
        auto_recurring: { transaction_amount: state.amount },
      });
    }
    if (url.includes('/preapproval/') && method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { status?: string };
      if (body.status) state.status = body.status;
      return jsonResponse(200, {
        id: state.preapprovalId,
        status: state.status,
        next_payment_date: state.nextPaymentDate ?? PERIOD_END.toISOString(),
      });
    }
    if (url.includes('/authorized_payments/search')) {
      return jsonResponse(200, {
        results: (state.payments ?? []).map((p) => ({
          id: p.id,
          status: p.status,
          transaction_amount: p.amount,
          date_created: p.date ?? new Date().toISOString(),
        })),
      });
    }
    return jsonResponse(404, { message: `unexpected ${method} ${url}` });
  };
}

async function buildTestApp(mpFetch?: FetchLike): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({
    jwtSecret: process.env.JWT_SECRET!,
    logger: false,
    mercadoPagoFetch: mpFetch,
  });
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = uniqueEmail(companyName.replace(/\s+/g, '').toLowerCase());
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { companyName, name: 'Admin', email, password: TEST_PASSWORD, acceptedTerms: true },
  });
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const token = res.json<{ token: string }>().token;
  return { token, email, tenantId: tenantIdFromToken(token) };
}

describe('billing MP (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    setBillingMpFetch(null);
    await app?.close();
    app = undefined;
    await getAiReplyQueue().close();
  });

  it('GET /billing/plans y /billing/status en prueba', async () => {
    app = await buildTestApp();
    const { token } = await registerTenant(app, 'Trial Status MP');

    const plans = await app.inject({
      method: 'GET',
      url: '/billing/plans',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(plans.statusCode, 200, plans.body);
    const catalog = plans.json<{
      products: Array<{ product: string; plans: unknown[] }>;
      comboDiscountPercent: number;
      trialDays: number;
    }>();
    assert.equal(catalog.comboDiscountPercent, 15);
    assert.equal(catalog.trialDays, 14);
    assert.ok(catalog.products.some((p) => p.product === 'crm'));

    const res = await app.inject({
      method: 'GET',
      url: '/billing/status',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<{
      products: Array<{ product: string; status: string; plan: string | null }>;
      subscription: null;
      usage: { agentsLimit: number; agents: number };
    }>();
    assert.equal(body.subscription, null);
    const crm = body.products.find((p) => p.product === 'crm');
    assert.ok(crm);
    assert.equal(crm.status, 'trialing');
    assert.equal(crm.plan, null);
    assert.equal(body.usage.agentsLimit, 10);
    assert.equal(body.usage.agents, 1);
  });

  it('invitar más agentes que el cupo del plan inicial devuelve 409', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Limite Agentes MP');
    const auth = { authorization: `Bearer ${token}` };

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: { status: 'active', plan: 'inicial' },
    });

    // inicial = 2 agentes; ya hay 1 (admin) → se puede invitar 1 más
    const ok = await app.inject({
      method: 'POST',
      url: '/team/invite',
      headers: auth,
      payload: { email: uniqueEmail('uno'), name: 'Uno', role: 'agent' },
    });
    assert.equal(ok.statusCode, 201, ok.body);

    const blocked = await app.inject({
      method: 'POST',
      url: '/team/invite',
      headers: auth,
      payload: { email: uniqueEmail('dos'), name: 'Dos', role: 'agent' },
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json<{ error: string }>().error, 'plan_limit_reached');
  });

  it('subscribe crea preapproval con el total correcto (combo + extras)', async () => {
    const expected = quote({
      items: [
        { product: 'crm', plan: 'inicial' },
        { product: 'ecommerce', plan: 'basico' },
      ],
      extraAgents: 2,
    });
    const preapprovalId = unique('preapp');
    const state = { preapprovalId, status: 'pending', amount: expected.total };
    app = await buildTestApp(mpFetchFactory(state));
    const { token, tenantId } = await registerTenant(app, 'Subscribe Combo');

    await prisma.tenantProduct.create({
      data: {
        tenantId,
        product: 'ecommerce',
        status: 'trialing',
        trialEndsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/billing/subscribe',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        items: [
          { product: 'crm', plan: 'inicial' },
          { product: 'ecommerce', plan: 'basico' },
        ],
        extraAgents: 2,
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.json<{ initPoint: string }>().initPoint, /mercadopago/);

    const sub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(sub.amount, expected.total);
    assert.equal(sub.status, 'pending');
    assert.equal(sub.mpPreapprovalId, preapprovalId);
    assert.equal(sub.extraAgents, 2);
  });

  it('sync authorized → active; pago rechazado → past_due con gracia 10 días', async () => {
    const preapprovalId = unique('preapp');
    const state = {
      preapprovalId,
      status: 'authorized',
      amount: 55_000,
      payments: [{ id: 'pay1', status: 'approved', amount: 55_000 }],
    };
    const fetchImpl = mpFetchFactory(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { tenantId } = await registerTenant(app, 'Sync Auth');

    await prisma.subscription.create({
      data: {
        tenantId,
        mpPreapprovalId: preapprovalId,
        mpStatus: 'pending',
        status: 'pending',
        amount: 55_000,
        extraAgents: 0,
        items: [{ product: 'crm', plan: 'inicial' }],
        payerEmail: 'a@example.com',
        initPoint: 'https://example.com',
      },
    });

    await syncSubscription(tenantId);
    const active = await prisma.tenantProduct.findUniqueOrThrow({
      where: { tenantId_product: { tenantId, product: 'crm' } },
    });
    assert.equal(active.status, 'active');
    assert.equal(active.plan, 'inicial');
    assert.equal(active.graceEndsAt, null);

    state.payments = [{ id: 'pay2', status: 'rejected', amount: 55_000 }];
    await syncSubscription(tenantId);
    const pastDue = await prisma.tenantProduct.findUniqueOrThrow({
      where: { tenantId_product: { tenantId, product: 'crm' } },
    });
    assert.equal(pastDue.status, 'past_due');
    assert.ok(pastDue.graceEndsAt);
    const graceMs = pastDue.graceEndsAt!.getTime() - Date.now();
    assert.ok(graceMs > 9 * 24 * 60 * 60 * 1000);
    assert.ok(graceMs < 11 * 24 * 60 * 60 * 1000);

    const firstGrace = pastDue.graceEndsAt!;
    await syncSubscription(tenantId);
    const again = await prisma.tenantProduct.findUniqueOrThrow({
      where: { tenantId_product: { tenantId, product: 'crm' } },
    });
    assert.equal(again.graceEndsAt!.toISOString(), firstGrace.toISOString());
  });

  it('ciclo: prueba vencida → expired; gracia vencida → suspended; exento no cambia', async () => {
    app = await buildTestApp();
    const { tenantId } = await registerTenant(app, 'Ciclo Billing');

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: { status: 'trialing', trialEndsAt: new Date(Date.now() - 1000) },
    });
    await runBillingCycle();
    assert.equal(
      (
        await prisma.tenantProduct.findUniqueOrThrow({
          where: { tenantId_product: { tenantId, product: 'crm' } },
        })
      ).status,
      'expired',
    );

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: {
        status: 'past_due',
        graceEndsAt: new Date(Date.now() - 1000),
        billingExempt: false,
      },
    });
    await runBillingCycle();
    assert.equal(
      (
        await prisma.tenantProduct.findUniqueOrThrow({
          where: { tenantId_product: { tenantId, product: 'crm' } },
        })
      ).status,
      'suspended',
    );

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: {
        status: 'trialing',
        trialEndsAt: new Date(Date.now() - 1000),
        billingExempt: true,
      },
    });
    await runBillingCycle();
    assert.equal(
      (
        await prisma.tenantProduct.findUniqueOrThrow({
          where: { tenantId_product: { tenantId, product: 'crm' } },
        })
      ).status,
      'trialing',
    );
  });

  async function seedAuthorizedSubscription(
    tenantId: string,
    preapprovalId: string,
    extra: { currentPeriodEnd?: Date } = {},
  ) {
    await prisma.subscription.create({
      data: {
        tenantId,
        mpPreapprovalId: preapprovalId,
        mpStatus: 'authorized',
        status: 'authorized',
        amount: 55_000,
        extraAgents: 0,
        items: [{ product: 'crm', plan: 'inicial' }],
        payerEmail: 'a@example.com',
        initPoint: 'https://example.com',
        currentPeriodEnd: extra.currentPeriodEnd ?? PERIOD_END,
      },
    });
    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: { status: 'active', plan: 'inicial' },
    });
  }

  async function crmStatus(tenantId: string): Promise<string> {
    return (
      await prisma.tenantProduct.findUniqueOrThrow({
        where: { tenantId_product: { tenantId, product: 'crm' } },
      })
    ).status;
  }

  it('cancelar → sync (MP cancelled) → fin del período → productos expired, idempotente', async () => {
    const preapprovalId = unique('preapp');
    const state: { preapprovalId: string; status: string; amount: number; nextPaymentDate?: string } = {
      preapprovalId,
      status: 'authorized',
      amount: 55_000,
    };
    const fetchImpl = mpFetchFactory(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, tenantId } = await registerTenant(app, 'Cancel Expira');
    await seedAuthorizedSubscription(tenantId, preapprovalId);

    const cancel = await app.inject({
      method: 'POST',
      url: '/billing/cancel',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(cancel.statusCode, 200, cancel.body);

    // El sync del ciclo pasa la suscripción a 'cancelled'; el acceso sigue hasta fin de período.
    await syncSubscription(tenantId);
    const afterSync = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(afterSync.status, 'cancelled');
    assert.equal(afterSync.cancelAtPeriodEnd, true);
    await runBillingCycle();
    assert.equal(await crmStatus(tenantId), 'active', 'sigue activo dentro del período pago');

    // Termina el período pago.
    state.nextPaymentDate = new Date(Date.now() - 60_000).toISOString();
    await syncSubscription(tenantId);
    await runBillingCycle();
    assert.equal(await crmStatus(tenantId), 'expired');

    const audits = () =>
      prisma.auditLog.count({
        where: { tenantId, action: 'billing.subscription_cancelled_period_end' },
      });
    const first = await audits();
    assert.equal(first, 1);
    await runBillingCycle();
    assert.equal(await audits(), first, 'segunda corrida no vuelve a auditar');
    assert.equal(await crmStatus(tenantId), 'expired');
  });

  it('cancelar con nextPaymentDate null en MP conserva el currentPeriodEnd guardado', async () => {
    const preapprovalId = unique('preapp');
    const state = { preapprovalId, status: 'cancelled', amount: 55_000 };
    const base = mpFetchFactory(state);
    const fetchImpl: FetchLike = async (url, init) => {
      const res = await base(url, init);
      if (url.includes('/preapproval/') && (init?.method ?? 'GET').toUpperCase() === 'GET') {
        const body = (await res.json()) as Record<string, unknown>;
        return jsonResponse(200, { ...body, next_payment_date: null });
      }
      return res;
    };
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { tenantId } = await registerTenant(app, 'Cancel Null Date');
    const past = new Date(Date.now() - 3_600_000);
    await seedAuthorizedSubscription(tenantId, preapprovalId, { currentPeriodEnd: past });

    await syncSubscription(tenantId);
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(sub.currentPeriodEnd?.toISOString(), past.toISOString());
    // Cancelado desde MP (no con /billing/cancel): igual queda marcado para expirar.
    assert.equal(sub.cancelAtPeriodEnd, true);
    await runBillingCycle();
    assert.equal(await crmStatus(tenantId), 'expired');
  });

  it('tras cancelar se puede volver a suscribir (sin 409) y change responde 409', async () => {
    const preapprovalId = unique('preapp');
    const state = { preapprovalId, status: 'authorized', amount: 55_000 };
    const fetchImpl = mpFetchFactory(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, tenantId } = await registerTenant(app, 'Cancel Resub');
    await seedAuthorizedSubscription(tenantId, preapprovalId);
    const headers = { authorization: `Bearer ${token}` };

    const cancel = await app.inject({ method: 'POST', url: '/billing/cancel', headers });
    assert.equal(cancel.statusCode, 200, cancel.body);
    // Todavía status 'authorized' (no corrió el sync), pero mpStatus 'cancelled'.
    const pending = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(pending.status, 'authorized');

    const change = await app.inject({
      method: 'POST',
      url: '/billing/change',
      headers,
      payload: { items: [{ product: 'crm', plan: 'crecimiento' }], extraAgents: 0 },
    });
    assert.equal(change.statusCode, 409, change.body);
    assert.equal(change.json<{ error: string }>().error, 'subscription_cancelled');
    const unchanged = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(unchanged.cancelAtPeriodEnd, true, 'change no des-cancela');

    state.amount = 155_000;
    const subscribe = await app.inject({
      method: 'POST',
      url: '/billing/subscribe',
      headers,
      payload: { items: [{ product: 'crm', plan: 'crecimiento' }], extraAgents: 0 },
    });
    assert.equal(subscribe.statusCode, 200, subscribe.body);
    assert.ok(subscribe.json<{ initPoint: string }>().initPoint.startsWith('https://'));
    const resub = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    // El checkout nuevo espera aparte: no pisa el período ya pago hasta que se autoriza.
    assert.ok(resub.pendingPreapprovalId);
    assert.equal(resub.status, 'authorized');
    assert.equal(resub.cancelAtPeriodEnd, true);
  });

  it('prueba de e-commerce vence aunque haya suscripción authorized solo de CRM', async () => {
    const preapprovalId = unique('preapp');
    app = await buildTestApp();
    const { tenantId } = await registerTenant(app, 'Trial Fuera Suscripcion');
    await seedAuthorizedSubscription(tenantId, preapprovalId);
    await prisma.tenantProduct.create({
      data: {
        tenantId,
        product: 'ecommerce',
        status: 'trialing',
        trialEndsAt: new Date(Date.now() - 1000),
      },
    });

    await runBillingCycle();
    const ecom = await prisma.tenantProduct.findUniqueOrThrow({
      where: { tenantId_product: { tenantId, product: 'ecommerce' } },
    });
    assert.equal(ecom.status, 'expired');
    assert.equal(await crmStatus(tenantId), 'active');
  });

  it('webhook: external_reference del body no dispara sync (solo se resuelve por mpPreapprovalId)', async () => {
    const preapprovalId = unique('preapp');
    const state = { preapprovalId, status: 'authorized', amount: 55_000 };
    const base = mpFetchFactory(state);
    let mpCalls = 0;
    const spy: FetchLike = async (url, init) => {
      mpCalls += 1;
      return base(url, init);
    };
    setBillingMpFetch(spy);
    app = await buildTestApp(spy);
    const { tenantId } = await registerTenant(app, 'Webhook Ref');
    await seedAuthorizedSubscription(tenantId, preapprovalId);
    mpCalls = 0;

    const res = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { external_reference: tenantId },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(mpCalls, 0, 'no debe consultar a MP por un tenantId que viene en el body');

    const ok = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: preapprovalId } },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.ok(mpCalls > 0, 'con el id del preapproval conocido sí sincroniza');
  });

  it('402 en ruta CRM con producto expired; /billing sigue accesible', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Expired Access');
    const auth = { authorization: `Bearer ${token}` };

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: { status: 'expired' },
    });

    const deals = await app.inject({ method: 'GET', url: '/deals', headers: auth });
    assert.equal(deals.statusCode, 402, deals.body);
    assert.equal(deals.json<{ error: string; status: string }>().error, 'product_inactive');
    assert.equal(deals.json<{ status: string }>().status, 'expired');

    const conversations = await app.inject({
      method: 'GET',
      url: '/conversations',
      headers: auth,
    });
    assert.equal(conversations.statusCode, 402, conversations.body);

    const billing = await app.inject({
      method: 'GET',
      url: '/billing/status',
      headers: auth,
    });
    assert.equal(billing.statusCode, 200, billing.body);

    const products = await app.inject({
      method: 'GET',
      url: '/products',
      headers: auth,
    });
    assert.equal(products.statusCode, 200, products.body);
  });

  it('cupo de IA: conversación nueva escala con cupo_ia; una que ya tuvo bot sigue', async () => {
    app = await buildTestApp();
    const { tenantId } = await registerTenant(app, 'Cupo IA');

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: { status: 'active', plan: 'inicial' },
    });

    const channel = await prisma.channel.create({
      data: { tenantId, type: 'webchat', status: 'connected', config: {} },
    });

    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(3, 0, 0, 0);
    const botAt = new Date(monthStart.getTime() + 60_000);
    const batchTag = unique('cupo');

    // 300 conversaciones con bot este mes (cupo del plan inicial)
    await prisma.contact.createMany({
      data: Array.from({ length: 300 }, (_, i) => ({
        tenantId,
        channelId: channel.id,
        externalId: `${batchTag}_${i}`,
        name: `C${i}`,
      })),
    });
    const contacts = await prisma.contact.findMany({
      where: { tenantId, channelId: channel.id, externalId: { startsWith: `${batchTag}_` } },
      select: { id: true },
      orderBy: { externalId: 'asc' },
    });
    assert.equal(contacts.length, 300);
    await prisma.conversation.createMany({
      data: contacts.map((c) => ({
        tenantId,
        channelId: channel.id,
        contactId: c.id,
        status: 'bot' as const,
      })),
    });
    const convs = await prisma.conversation.findMany({
      where: { tenantId, channelId: channel.id, contactId: { in: contacts.map((c) => c.id) } },
      select: { id: true },
    });
    await prisma.message.createMany({
      data: convs.map((c) => ({
        conversationId: c.id,
        tenantId,
        direction: 'out' as const,
        sender: 'bot' as const,
        content: 'hola',
        contentType: 'text',
        createdAt: botAt,
      })),
    });

    const contactNew = await prisma.contact.create({
      data: {
        tenantId,
        channelId: channel.id,
        externalId: unique('new'),
        name: 'Nueva',
      },
    });
    const convNew = await prisma.conversation.create({
      data: {
        tenantId,
        channelId: channel.id,
        contactId: contactNew.id,
        status: 'bot',
      },
    });

    let generateCalled = false;
    await processAiReplyJob(
      { data: { conversationId: convNew.id } } as never,
      undefined,
      'all',
      {
        generateReply: async () => {
          generateCalled = true;
          return { reply: 'no debería' };
        },
      },
    );
    assert.equal(generateCalled, false);
    const escalated = await prisma.conversation.findUniqueOrThrow({ where: { id: convNew.id } });
    assert.equal(escalated.status, 'needs_human');
    assert.equal(escalated.escalationReason, 'cupo_ia');

    // Conversación que ya tuvo bot este mes: sigue pudiendo generar
    const existingWithBot = await prisma.conversation.findFirstOrThrow({
      where: { tenantId, messages: { some: { sender: 'bot' } } },
      select: { id: true },
    });
    await prisma.conversation.update({
      where: { id: existingWithBot.id },
      data: { status: 'bot', escalationReason: null, escalatedAt: null },
    });
    generateCalled = false;
    await processAiReplyJob(
      { data: { conversationId: existingWithBot.id } } as never,
      undefined,
      'all',
      {
        generateReply: async () => {
          generateCalled = true;
          return { reply: 'sigue ok' };
        },
      },
    );
    assert.equal(generateCalled, true);
  });

  it('webhook de suscripción siempre responde 200', async () => {
    const preapprovalId = unique('preapp');
    const state = {
      preapprovalId,
      status: 'authorized',
      amount: 55_000,
      payments: [{ id: 'pay1', status: 'approved', amount: 55_000 }],
    };
    app = await buildTestApp(mpFetchFactory(state));
    const { tenantId } = await registerTenant(app, 'Webhook MP');

    await prisma.subscription.create({
      data: {
        tenantId,
        mpPreapprovalId: preapprovalId,
        mpStatus: 'pending',
        status: 'pending',
        amount: 55_000,
        items: [{ product: 'crm', plan: 'inicial' }],
        payerEmail: 'w@example.com',
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { type: 'subscription_preapproval', data: { id: preapprovalId } },
    });
    assert.equal(res.statusCode, 200, res.body);

    const product = await prisma.tenantProduct.findUniqueOrThrow({
      where: { tenantId_product: { tenantId, product: 'crm' } },
    });
    assert.equal(product.status, 'active');

    const broken = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { nonsense: true },
    });
    assert.equal(broken.statusCode, 200, broken.body);
  });
});
