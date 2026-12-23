import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import type { FetchLike } from '../lib/mercadopago';
import { setBillingMpFetch, processBillingCycle } from '../platform/billing-sync';
import { quote, type QuoteItemInput } from '../platform/plans';
import { TEST_PASSWORD } from '../test-support/passwords';

/**
 * Suscripción ya pagada, cancelada, y un checkout de reemplazo que nadie autoriza.
 * El checkout nuevo no puede pisar el preapproval vigente ni la marca de fin de
 * período: el acceso sigue solo hasta el período ya pago y después se corta.
 */

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';
process.env.MP_PLATFORM_ACCESS_TOKEN = 'TEST-MP-PLATFORM-TOKEN';
process.env.PUBLIC_APP_URL = 'https://app.kora.test';

// Siempre en el futuro: con una fecha fija la prueba se rompía sola al pasar ese día.
const PAID_PERIOD_END = new Date(Math.floor(Date.now() / 86_400_000 + 20) * 86_400_000).toISOString();
const PAST_PERIOD_END = '2026-12-01T00:00:00.000Z';
const UNPAID_NEXT_PAYMENT = new Date(Math.floor(Date.now() / 86_400_000 + 365) * 86_400_000).toISOString();
const AUTHORIZED_NEXT_PAYMENT = new Date(Math.floor(Date.now() / 86_400_000 + 50) * 86_400_000).toISOString();

const PAID_ITEMS: QuoteItemInput[] = [
  { product: 'crm', plan: 'escala' },
  { product: 'ecommerce', plan: 'pro' },
];
const PAID_EXTRA_AGENTS = 3;

function unique(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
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

interface PreapprovalState {
  id: string;
  status: string;
  nextPaymentDate: string | null;
  amount: number;
  payments: Array<{ id: string; status: string; amount: number; date: string }>;
}

/**
 * Doble de la API de preapproval que `mercadopago.ts` parsea:
 * POST crea el checkout pendiente, GET/PUT leen el id pedido, y
 * authorized_payments/search devuelve los pagos de ese id.
 */
function preapprovalFetch(states: Map<string, PreapprovalState>): FetchLike {
  return async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const parsed = new URL(url);
    const queryId = parsed.searchParams.get('preapproval_id');
    const marker = '/preapproval/';
    const pathIndex = parsed.pathname.indexOf(marker);
    const pathId =
      pathIndex === -1 ? null : decodeURIComponent(parsed.pathname.slice(pathIndex + marker.length));

    if (parsed.pathname.endsWith('/preapproval') && method === 'POST') {
      const created = [...states.values()].find((state) => state.status === 'pending');
      assert.ok(created, 'el doble no tiene un preapproval pendiente para el POST');
      return jsonResponse(201, {
        id: created.id,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${created.id}`,
        status: 'pending',
        next_payment_date: created.nextPaymentDate,
        external_reference: 'tenant',
        auto_recurring: { transaction_amount: created.amount, currency_id: 'ARS' },
      });
    }

    const id = queryId ?? pathId;
    const state = id ? states.get(id) : undefined;
    if (!state) {
      return jsonResponse(404, { message: 'not_found' });
    }

    if (parsed.pathname.includes('/authorized_payments/search') && method === 'GET') {
      return jsonResponse(200, {
        results: state.payments.map((payment) => ({
          id: payment.id,
          status: payment.status,
          transaction_amount: payment.amount,
          date_created: payment.date,
        })),
      });
    }

    if (pathId && method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { status?: string };
      if (typeof body.status === 'string') {
        state.status = body.status;
      }
      return jsonResponse(200, {
        id: state.id,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.id}`,
        next_payment_date: state.nextPaymentDate,
        auto_recurring: { transaction_amount: state.amount, currency_id: 'ARS' },
      });
    }

    if (pathId && method === 'GET') {
      return jsonResponse(200, {
        id: state.id,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.id}`,
        next_payment_date: state.nextPaymentDate,
        external_reference: 'tenant',
        auto_recurring: { transaction_amount: state.amount, currency_id: 'ARS' },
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

async function seedPaidSubscription(
  tenantId: string,
  payerEmail: string,
  preapprovalId: string,
  currentPeriodEnd: string,
) {
  const paid = quote({ items: PAID_ITEMS, extraAgents: PAID_EXTRA_AGENTS });
  await prisma.subscription.create({
    data: {
      tenantId,
      mpPreapprovalId: preapprovalId,
      mpStatus: 'authorized',
      status: 'authorized',
      amount: paid.total,
      extraAgents: PAID_EXTRA_AGENTS,
      items: PAID_ITEMS,
      payerEmail,
      initPoint: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${preapprovalId}`,
      currentPeriodEnd: new Date(currentPeriodEnd),
      cancelAtPeriodEnd: false,
    },
  });
  await prisma.tenantProduct.update({
    where: { tenantId_product: { tenantId, product: 'crm' } },
    data: { status: 'active', plan: 'escala', trialEndsAt: null },
  });
  await prisma.tenantProduct.create({
    data: {
      tenantId,
      product: 'ecommerce',
      status: 'active',
      plan: 'pro',
    },
  });
  await prisma.store.create({
    data: {
      tenantId,
      name: 'Tienda pagada',
      slug: unique('tienda'),
      status: 'published',
    },
  });
}

async function cancelSubscription(app: FastifyInstance, token: string) {
  const cancel = await app.inject({
    method: 'POST',
    url: '/billing/cancel',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(cancel.statusCode, 200, cancel.body);
  const body = cancel.json<{ cancelAtPeriodEnd: boolean; mpStatus: string | null }>();
  assert.equal(body.cancelAtPeriodEnd, true);
  assert.equal(body.mpStatus, 'cancelled');
}

async function productState(tenantId: string, product: 'crm' | 'ecommerce') {
  const row = await prisma.tenantProduct.findUniqueOrThrow({
    where: { tenantId_product: { tenantId, product } },
    select: { status: true, plan: true },
  });
  return { status: row.status, plan: row.plan };
}

async function accessCodes(app: FastifyInstance, token: string, slug: string) {
  const headers = { authorization: `Bearer ${token}` };
  const [deals, store, catalog] = await Promise.all([
    app.inject({ method: 'GET', url: '/deals', headers }),
    app.inject({ method: 'GET', url: '/store', headers }),
    app.inject({ method: 'GET', url: `/public/stores/${slug}` }),
  ]);
  return { deals: deals.statusCode, store: store.statusCode, catalog: catalog.statusCode };
}

describe('checkout de reemplazo impago después de cancelar', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    setBillingMpFetch(null);
    await app?.close();
    app = undefined;
  });

  it('no pisa la suscripción paga ni corta el acceso antes de que termine el período ya pago', async () => {
    const paidId = unique('pre_paid');
    const unpaidId = unique('pre_unpaid');
    const states = new Map<string, PreapprovalState>([
      [
        paidId,
        {
          id: paidId,
          status: 'authorized',
          nextPaymentDate: null,
          amount: quote({ items: PAID_ITEMS, extraAgents: PAID_EXTRA_AGENTS }).total,
          payments: [],
        },
      ],
      [
        unpaidId,
        {
          id: unpaidId,
          status: 'pending',
          nextPaymentDate: UNPAID_NEXT_PAYMENT,
          amount: quote({ items: [{ product: 'crm', plan: 'inicial' }], extraAgents: 0 }).total,
          payments: [],
        },
      ],
    ]);
    const fetchImpl = preapprovalFetch(states);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Reemplazo Dentro Periodo');
    await seedPaidSubscription(tenantId, email, paidId, PAID_PERIOD_END);
    const slug = (await prisma.store.findUniqueOrThrow({ where: { tenantId } })).slug;

    await cancelSubscription(app, token);
    const subscribe = await app.inject({
      method: 'POST',
      url: '/billing/subscribe',
      headers: { authorization: `Bearer ${token}` },
      payload: { items: [{ product: 'crm', plan: 'inicial' }], extraAgents: 0 },
    });
    assert.equal(subscribe.statusCode, 200, subscribe.body);
    assert.ok(subscribe.json<{ initPoint: string }>().initPoint.startsWith('https://'));

    const during = await accessCodes(app, token, slug);
    assert.deepEqual(during, { deals: 200, store: 200, catalog: 200 });

    const live = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(live.mpPreapprovalId, paidId);
    assert.equal(live.cancelAtPeriodEnd, true);
    assert.equal(live.status, 'authorized');
    assert.equal(live.extraAgents, PAID_EXTRA_AGENTS);
    assert.equal(live.amount, quote({ items: PAID_ITEMS, extraAgents: PAID_EXTRA_AGENTS }).total);
    assert.equal(live.currentPeriodEnd?.toISOString(), PAID_PERIOD_END);
    assert.deepEqual(
      (live.items as unknown as QuoteItemInput[]).map((item) => ({ product: item.product, plan: item.plan })),
      PAID_ITEMS,
    );
    assert.deepEqual(await productState(tenantId, 'crm'), { status: 'active', plan: 'escala' });
    assert.deepEqual(await productState(tenantId, 'ecommerce'), { status: 'active', plan: 'pro' });

    await prisma.subscription.update({
      where: { tenantId },
      data: { lastSyncAt: new Date(0) },
    });
    const status = await app.inject({
      method: 'GET',
      url: '/billing/status',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(status.statusCode, 200, status.body);
    const webhook = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: unpaidId } },
    });
    assert.equal(webhook.statusCode, 200, webhook.body);
    await processBillingCycle();

    const afterCycle = await accessCodes(app, token, slug);
    assert.deepEqual(afterCycle, { deals: 200, store: 200, catalog: 200 });
    const synced = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(synced.mpPreapprovalId, paidId);
    assert.equal(synced.cancelAtPeriodEnd, true);
    assert.notEqual(synced.status, 'pending');
    assert.equal(synced.currentPeriodEnd?.toISOString(), PAID_PERIOD_END);
    assert.equal(synced.extraAgents, PAID_EXTRA_AGENTS);
    assert.deepEqual(await productState(tenantId, 'crm'), { status: 'active', plan: 'escala' });
    assert.deepEqual(await productState(tenantId, 'ecommerce'), { status: 'active', plan: 'pro' });
    const usage = status.json<{ usage: { agentsLimit: number } }>();
    assert.equal(usage.usage.agentsLimit, 13);
  });

  it('al terminar el período pago, el ciclo corta CRM y la tienda aunque el checkout nuevo siga pendiente', async () => {
    const controlId = unique('pre_control');
    const paidId = unique('pre_paid');
    const unpaidId = unique('pre_unpaid');
    const states = new Map<string, PreapprovalState>([
      [
        controlId,
        {
          id: controlId,
          status: 'authorized',
          nextPaymentDate: null,
          amount: 55_000,
          payments: [],
        },
      ],
      [
        paidId,
        {
          id: paidId,
          status: 'authorized',
          nextPaymentDate: null,
          amount: quote({ items: PAID_ITEMS, extraAgents: PAID_EXTRA_AGENTS }).total,
          payments: [],
        },
      ],
      [
        unpaidId,
        {
          id: unpaidId,
          status: 'pending',
          nextPaymentDate: UNPAID_NEXT_PAYMENT,
          amount: quote({ items: [{ product: 'crm', plan: 'inicial' }], extraAgents: 0 }).total,
          payments: [],
        },
      ],
    ]);
    const fetchImpl = preapprovalFetch(states);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);

    const control = await registerTenant(app, 'Cancelacion Sin Reemplazo');
    const paid = quote({ items: [{ product: 'crm', plan: 'inicial' }], extraAgents: 0 });
    await prisma.subscription.create({
      data: {
        tenantId: control.tenantId,
        mpPreapprovalId: controlId,
        mpStatus: 'authorized',
        status: 'authorized',
        amount: paid.total,
        extraAgents: 0,
        items: [{ product: 'crm', plan: 'inicial' }],
        payerEmail: control.email,
        initPoint: 'https://www.mercadopago.com.ar/subscriptions/checkout',
        currentPeriodEnd: new Date(PAST_PERIOD_END),
      },
    });
    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId: control.tenantId, product: 'crm' } },
      data: { status: 'active', plan: 'inicial', trialEndsAt: null },
    });
    await cancelSubscription(app, control.token);

    const attack = await registerTenant(app, 'Reemplazo Impago Vencido');
    await seedPaidSubscription(attack.tenantId, attack.email, paidId, PAST_PERIOD_END);
    const slug = (await prisma.store.findUniqueOrThrow({ where: { tenantId: attack.tenantId } })).slug;
    await cancelSubscription(app, attack.token);
    const subscribe = await app.inject({
      method: 'POST',
      url: '/billing/subscribe',
      headers: { authorization: `Bearer ${attack.token}` },
      payload: { items: [{ product: 'crm', plan: 'inicial' }], extraAgents: 0 },
    });
    assert.equal(subscribe.statusCode, 200, subscribe.body);
    assert.equal((await accessCodes(app, attack.token, slug)).deals, 200);

    await prisma.subscription.update({
      where: { tenantId: attack.tenantId },
      data: { lastSyncAt: new Date(0) },
    });
    const status = await app.inject({
      method: 'GET',
      url: '/billing/status',
      headers: { authorization: `Bearer ${attack.token}` },
    });
    assert.equal(status.statusCode, 200, status.body);
    const webhook = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: unpaidId } },
    });
    assert.equal(webhook.statusCode, 200, webhook.body);
    await processBillingCycle();

    assert.equal(await productState(control.tenantId, 'crm').then((row) => row.status), 'expired');

    const ended = await accessCodes(app, attack.token, slug);
    assert.deepEqual(
      {
        ...ended,
        crm: await productState(attack.tenantId, 'crm'),
        ecommerce: await productState(attack.tenantId, 'ecommerce'),
        periodEnd: (
          await prisma.subscription.findUniqueOrThrow({ where: { tenantId: attack.tenantId } })
        ).currentPeriodEnd?.toISOString(),
      },
      {
        deals: 402,
        store: 402,
        catalog: 404,
        crm: { status: 'expired', plan: 'escala' },
        ecommerce: { status: 'expired', plan: 'pro' },
        periodEnd: PAST_PERIOD_END,
      },
    );
  });

  it('cuando el checkout de reemplazo se autoriza, pasa a ser la suscripción vigente', async () => {
    const paidId = unique('pre_paid');
    const unpaidId = unique('pre_unpaid');
    const replacementItems: QuoteItemInput[] = [
      { product: 'crm', plan: 'crecimiento' },
      { product: 'ecommerce', plan: 'pro' },
    ];
    const replacement = quote({ items: replacementItems, extraAgents: 1 });
    const states = new Map<string, PreapprovalState>([
      [
        paidId,
        {
          id: paidId,
          status: 'authorized',
          nextPaymentDate: null,
          amount: quote({ items: PAID_ITEMS, extraAgents: PAID_EXTRA_AGENTS }).total,
          payments: [],
        },
      ],
      [
        unpaidId,
        {
          id: unpaidId,
          status: 'pending',
          nextPaymentDate: UNPAID_NEXT_PAYMENT,
          amount: replacement.total,
          payments: [],
        },
      ],
    ]);
    const fetchImpl = preapprovalFetch(states);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Reemplazo Autorizado');
    await seedPaidSubscription(tenantId, email, paidId, PAID_PERIOD_END);
    const slug = (await prisma.store.findUniqueOrThrow({ where: { tenantId } })).slug;
    await cancelSubscription(app, token);

    const subscribe = await app.inject({
      method: 'POST',
      url: '/billing/subscribe',
      headers: { authorization: `Bearer ${token}` },
      payload: { items: replacementItems, extraAgents: 1 },
    });
    assert.equal(subscribe.statusCode, 200, subscribe.body);

    const pending = states.get(unpaidId);
    assert.ok(pending);
    pending.status = 'authorized';
    pending.nextPaymentDate = AUTHORIZED_NEXT_PAYMENT;
    pending.payments = [
      {
        id: unique('pay'),
        status: 'approved',
        amount: replacement.total,
        date: '2026-12-08T12:00:00.000Z',
      },
    ];

    const webhook = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: unpaidId } },
    });
    assert.equal(webhook.statusCode, 200, webhook.body);
    await processBillingCycle();

    const live = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(live.mpPreapprovalId, unpaidId);
    assert.equal(live.status, 'authorized');
    assert.equal(live.cancelAtPeriodEnd, false);
    assert.equal(live.extraAgents, 1);
    assert.equal(live.amount, replacement.total);
    assert.equal(live.currentPeriodEnd?.toISOString(), AUTHORIZED_NEXT_PAYMENT);
    assert.deepEqual(
      (live.items as unknown as QuoteItemInput[]).map((item) => ({ product: item.product, plan: item.plan })),
      replacementItems,
    );
    assert.deepEqual(await productState(tenantId, 'crm'), { status: 'active', plan: 'crecimiento' });
    assert.deepEqual(await productState(tenantId, 'ecommerce'), { status: 'active', plan: 'pro' });
    assert.deepEqual(await accessCodes(app, token, slug), { deals: 200, store: 200, catalog: 200 });
  });
});
