import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ProductStatus } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import type { FetchLike } from '../lib/mercadopago';
import { processBillingCycle, runBillingCycle, setBillingMpFetch } from '../platform/billing-sync';
import { quote, type QuoteItemInput } from '../platform/plans';
import { ACCESS_STATUSES, hasProductAccess } from '../platform/products';
import { getAiReplyQueue } from '../queues/ai-reply';

/**
 * Un administrador de la empresa puede sacar un producto de la suscripción
 * autorizada (o reemplazarla mientras está pausada). Mercado Pago pasa a
 * cobrar solo lo que quedó en la lista, pero el producto omitido sigue
 * `active`: el cambio no lo marca `past_due` y el ciclo de vencimiento solo
 * expira los productos que siguen en `Subscription.items`.
 *
 * Estos tests fallan mientras ese acceso sigue abierto después del período
 * que sí se pagó. Tienen que pasar cuando el producto omitido queda `past_due`
 * hasta `currentPeriodEnd` (la misma regla que el checkout pendiente) y el
 * ciclo le corta el acceso al terminar ese período.
 *
 * Requieren DATABASE_URL y REDIS_URL.
 *
 * No cubre `tickets` (el body de billing no lo acepta) ni
 * `promotePendingCheckout`, que ya marca `past_due` al promover un checkout.
 */

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';
process.env.MP_PLATFORM_ACCESS_TOKEN = 'TEST-MP-PLATFORM-TOKEN';
process.env.PUBLIC_APP_URL = 'https://app.kora.test';

const COMBO: QuoteItemInput[] = [
  { product: 'crm', plan: 'crecimiento' },
  { product: 'ecommerce', plan: 'pro' },
];
const CRM_ONLY: QuoteItemInput[] = [{ product: 'crm', plan: 'inicial' }];
const ECOM_ONLY: QuoteItemInput[] = [{ product: 'ecommerce', plan: 'basico' }];
const CHEAPER_COMBO: QuoteItemInput[] = [
  { product: 'crm', plan: 'inicial' },
  { product: 'ecommerce', plan: 'pro' },
];

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function uniqueEmail(prefix: string): string {
  return `${unique(prefix)}@example.com`;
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

interface MpState {
  preapprovalId: string;
  status: string;
  amount: number;
  nextPaymentDate: string | null;
  payments: Array<{ id: string; status: string; amount: number; date: string }>;
  /** Montos enviados en PUT/POST de preapproval, en orden. */
  chargedAmounts: number[];
}

/**
 * Responde lo que `updatePreapproval`, `getPreapproval`, `createPreapproval`
 * y `searchAuthorizedPayments` leen de la API de Mercado Pago
 * (`apps/backend/src/lib/mercadopago.ts`).
 */
function mpFetch(state: MpState): FetchLike {
  return async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const auto =
      typeof body.auto_recurring === 'object' && body.auto_recurring !== null
        ? (body.auto_recurring as Record<string, unknown>)
        : null;
    const sentAmount = auto?.transaction_amount;

    if (url === 'https://api.mercadopago.com/preapproval' && method === 'POST') {
      assert.equal(typeof sentAmount, 'number');
      state.preapprovalId = unique('pre_new');
      state.status = 'pending';
      state.amount = sentAmount as number;
      state.chargedAmounts.push(sentAmount as number);
      return jsonResponse(201, {
        id: state.preapprovalId,
        status: 'pending',
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        next_payment_date: state.nextPaymentDate,
        auto_recurring: { transaction_amount: state.amount, currency_id: 'ARS' },
      });
    }

    if (url.startsWith('https://api.mercadopago.com/preapproval/') && method === 'PUT') {
      if (typeof sentAmount === 'number') {
        state.amount = sentAmount;
        state.chargedAmounts.push(sentAmount);
      }
      if (typeof body.status === 'string') {
        state.status = body.status;
      }
      return jsonResponse(200, {
        id: state.preapprovalId,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        next_payment_date: state.nextPaymentDate,
        auto_recurring: { transaction_amount: state.amount, currency_id: 'ARS' },
      });
    }

    if (url.startsWith('https://api.mercadopago.com/preapproval/') && method === 'GET') {
      return jsonResponse(200, {
        id: state.preapprovalId,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        next_payment_date: state.nextPaymentDate,
        auto_recurring: { transaction_amount: state.amount, currency_id: 'ARS' },
      });
    }

    if (url.startsWith('https://api.mercadopago.com/authorized_payments/search')) {
      return jsonResponse(200, {
        results: state.payments.map((payment) => ({
          id: payment.id,
          status: payment.status,
          transaction_amount: payment.amount,
          date_created: payment.date,
        })),
      });
    }

    return jsonResponse(404, { message: `unexpected ${method} ${url}` });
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
  const email = uniqueEmail(companyName.replace(/\s+/g, '').toLowerCase());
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
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const token = res.json<{ token: string }>().token;
  return { token, email, tenantId: tenantIdFromToken(token) };
}

async function seedPaidCombo(
  tenantId: string,
  payerEmail: string,
  preapprovalId: string,
  currentPeriodEnd: Date | null,
  ecommerce: { status?: 'active'; billingExempt?: boolean } = {},
) {
  const paid = quote({ items: COMBO, extraAgents: 0 });
  await prisma.subscription.create({
    data: {
      tenantId,
      mpPreapprovalId: preapprovalId,
      mpStatus: 'authorized',
      status: 'authorized',
      amount: paid.total,
      extraAgents: 0,
      items: COMBO,
      payerEmail,
      initPoint: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${preapprovalId}`,
      currentPeriodEnd,
      cancelAtPeriodEnd: false,
    },
  });
  await prisma.tenantProduct.update({
    where: { tenantId_product: { tenantId, product: 'crm' } },
    data: { status: 'active', plan: 'crecimiento', trialEndsAt: null, graceEndsAt: null },
  });
  await prisma.tenantProduct.create({
    data: {
      tenantId,
      product: 'ecommerce',
      status: 'active',
      plan: 'pro',
      billingExempt: ecommerce.billingExempt ?? false,
    },
  });
  const slug = unique('tienda');
  await prisma.store.create({
    data: { tenantId, name: 'Tienda', slug, status: 'published' },
  });
  return slug;
}

async function productRow(tenantId: string, product: 'crm' | 'ecommerce') {
  const row = await prisma.tenantProduct.findUniqueOrThrow({
    where: { tenantId_product: { tenantId, product } },
    select: { status: true, plan: true, graceEndsAt: true, billingExempt: true },
  });
  return {
    status: row.status,
    plan: row.plan,
    graceEndsAt: row.graceEndsAt?.toISOString() ?? null,
    billingExempt: row.billingExempt,
    open: ACCESS_STATUSES.has(row.status),
  };
}

async function routeCodes(app: FastifyInstance, token: string, slug: string) {
  const headers = { authorization: `Bearer ${token}` };
  const [deals, store, catalog, publicStore, publicCatalog] = await Promise.all([
    app.inject({ method: 'GET', url: '/deals', headers }),
    app.inject({ method: 'GET', url: '/store', headers }),
    app.inject({ method: 'GET', url: '/store/products', headers }),
    app.inject({ method: 'GET', url: `/public/stores/${slug}` }),
    app.inject({ method: 'GET', url: `/public/stores/${slug}/products` }),
  ]);
  return {
    deals: deals.statusCode,
    store: store.statusCode,
    catalog: catalog.statusCode,
    publicStore: publicStore.statusCode,
    publicCatalog: publicCatalog.statusCode,
  };
}

function closedStatus(status: ProductStatus): boolean {
  return status === 'suspended' || status === 'expired';
}

describe('producto omitido en el cambio de suscripción', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    setBillingMpFetch(null);
    await app?.close();
    app = undefined;
    await getAiReplyQueue().close();
  });

  it('POST /billing/change con solo CRM baja el cobro y el e-commerce queda past_due hasta el fin del período pago', async () => {
    const preapprovalId = unique('pre_combo');
    const periodEnd = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const paid = quote({ items: COMBO, extraAgents: 0 });
    const crmOnly = quote({ items: CRM_ONLY, extraAgents: 0 });
    assert.ok(crmOnly.total < paid.total);
    const state: MpState = {
      preapprovalId,
      status: 'authorized',
      amount: paid.total,
      nextPaymentDate: periodEnd.toISOString(),
      payments: [
        {
          id: unique('pay'),
          status: 'approved',
          amount: paid.total,
          date: new Date().toISOString(),
        },
      ],
      chargedAmounts: [],
    };
    const fetchImpl = mpFetch(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Cambio Sin Ecommerce');
    const slug = await seedPaidCombo(tenantId, email, preapprovalId, periodEnd);
    const headers = { authorization: `Bearer ${token}` };

    const change = await app.inject({
      method: 'POST',
      url: '/billing/change',
      headers,
      payload: { items: CRM_ONLY, extraAgents: 0 },
    });
    assert.equal(change.statusCode, 200, change.body);
    const changed = await productRow(tenantId, 'ecommerce');
    const crm = await productRow(tenantId, 'crm');

    const webhook = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: preapprovalId } },
    });
    assert.equal(webhook.statusCode, 200, webhook.body);
    await processBillingCycle();
    const during = await routeCodes(app, token, slug);
    const afterSync = await productRow(tenantId, 'ecommerce');
    const crmAfterSync = await productRow(tenantId, 'crm');

    await runBillingCycle(new Date(periodEnd.getTime() + 1000));
    const afterCycle = await productRow(tenantId, 'ecommerce');
    const ended = await routeCodes(app, token, slug);
    const subscription = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });

    assert.deepEqual(
      {
        chargedAmounts: state.chargedAmounts,
        subscriptionAmount: subscription.amount,
        items: subscription.items,
        ecommerceAfterChange: changed,
        crmAfterChange: { status: crm.status, plan: crm.plan },
        ecommerceAfterSync: afterSync,
        crmAfterSync: { status: crmAfterSync.status, plan: crmAfterSync.plan, open: crmAfterSync.open },
        during,
        ecommerceClosedAfterPeriod: closedStatus(afterCycle.status),
        ecommerceOpenAfterPeriod: afterCycle.open,
        ended,
        crmStillOpen: (await hasProductAccess(tenantId, 'crm')),
      },
      {
        chargedAmounts: [crmOnly.total],
        subscriptionAmount: crmOnly.total,
        items: CRM_ONLY,
        ecommerceAfterChange: {
          status: 'past_due',
          plan: 'pro',
          graceEndsAt: periodEnd.toISOString(),
          billingExempt: false,
          open: true,
        },
        crmAfterChange: { status: 'active', plan: 'inicial' },
        ecommerceAfterSync: {
          status: 'past_due',
          plan: 'pro',
          graceEndsAt: periodEnd.toISOString(),
          billingExempt: false,
          open: true,
        },
        crmAfterSync: { status: 'active', plan: 'inicial', open: true },
        during: { deals: 200, store: 200, catalog: 200, publicStore: 200, publicCatalog: 200 },
        ecommerceClosedAfterPeriod: true,
        ecommerceOpenAfterPeriod: false,
        ended: { deals: 200, store: 402, catalog: 402, publicStore: 404, publicCatalog: 404 },
        crmStillOpen: true,
      },
    );
  });

  it('POST /billing/change que deja solo e-commerce marca el CRM past_due y /deals corta al fin del período', async () => {
    const preapprovalId = unique('pre_combo');
    const periodEnd = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const paid = quote({ items: COMBO, extraAgents: 0 });
    const ecomOnly = quote({ items: ECOM_ONLY, extraAgents: 0 });
    const state: MpState = {
      preapprovalId,
      status: 'authorized',
      amount: paid.total,
      nextPaymentDate: periodEnd.toISOString(),
      payments: [
        {
          id: unique('pay'),
          status: 'approved',
          amount: paid.total,
          date: new Date().toISOString(),
        },
      ],
      chargedAmounts: [],
    };
    const fetchImpl = mpFetch(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Cambio Sin CRM');
    const slug = await seedPaidCombo(tenantId, email, preapprovalId, periodEnd);

    const change = await app.inject({
      method: 'POST',
      url: '/billing/change',
      headers: { authorization: `Bearer ${token}` },
      payload: { items: ECOM_ONLY, extraAgents: 0 },
    });
    assert.equal(change.statusCode, 200, change.body);
    const crmAfterChange = await productRow(tenantId, 'crm');

    const webhook = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: preapprovalId } },
    });
    assert.equal(webhook.statusCode, 200, webhook.body);
    const crmAfterSync = await productRow(tenantId, 'crm');
    const ecomAfterSync = await productRow(tenantId, 'ecommerce');

    await runBillingCycle(new Date(periodEnd.getTime() + 1000));
    const ended = await routeCodes(app, token, slug);
    const crmAfterCycle = await productRow(tenantId, 'crm');

    assert.deepEqual(
      {
        chargedAmounts: state.chargedAmounts,
        crmAfterChange,
        crmAfterSync,
        ecommerceStaysOpen: ecomAfterSync.open,
        ecommerceStatus: ecomAfterSync.status,
        crmClosedAfterPeriod: closedStatus(crmAfterCycle.status),
        ended,
      },
      {
        chargedAmounts: [ecomOnly.total],
        crmAfterChange: {
          status: 'past_due',
          plan: 'crecimiento',
          graceEndsAt: periodEnd.toISOString(),
          billingExempt: false,
          open: true,
        },
        crmAfterSync: {
          status: 'past_due',
          plan: 'crecimiento',
          graceEndsAt: periodEnd.toISOString(),
          billingExempt: false,
          open: true,
        },
        ecommerceStaysOpen: true,
        ecommerceStatus: 'active',
        crmClosedAfterPeriod: true,
        ended: { deals: 402, store: 200, catalog: 200, publicStore: 200, publicCatalog: 200 },
      },
    );
  });

  it('cancelar después de omitir el producto no lo deja activo cuando termina el período', async () => {
    const preapprovalId = unique('pre_combo');
    const periodEnd = new Date(Date.now() - 60 * 60 * 1000);
    const paid = quote({ items: COMBO, extraAgents: 0 });
    const crmOnly = quote({ items: CRM_ONLY, extraAgents: 0 });
    const state: MpState = {
      preapprovalId,
      status: 'authorized',
      amount: paid.total,
      nextPaymentDate: periodEnd.toISOString(),
      payments: [
        {
          id: unique('pay'),
          status: 'approved',
          amount: paid.total,
          date: new Date(periodEnd.getTime() - 24 * 60 * 60 * 1000).toISOString(),
        },
      ],
      chargedAmounts: [],
    };
    const fetchImpl = mpFetch(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Cambio Y Cancelacion');
    const slug = await seedPaidCombo(tenantId, email, preapprovalId, periodEnd);
    const headers = { authorization: `Bearer ${token}` };

    const change = await app.inject({
      method: 'POST',
      url: '/billing/change',
      headers,
      payload: { items: CRM_ONLY, extraAgents: 0 },
    });
    assert.equal(change.statusCode, 200, change.body);
    const omitted = await productRow(tenantId, 'ecommerce');

    const cancel = await app.inject({ method: 'POST', url: '/billing/cancel', headers });
    assert.equal(cancel.statusCode, 200, cancel.body);
    await processBillingCycle();

    const ecommerce = await productRow(tenantId, 'ecommerce');
    const crm = await productRow(tenantId, 'crm');
    const ended = await routeCodes(app, token, slug);

    assert.deepEqual(
      {
        chargedAmounts: state.chargedAmounts,
        omittedBeforeCancel: omitted,
        ecommerceClosed: closedStatus(ecommerce.status),
        ecommerceOpen: ecommerce.open,
        crmClosed: closedStatus(crm.status),
        ended,
      },
      {
        chargedAmounts: [crmOnly.total],
        omittedBeforeCancel: {
          status: 'past_due',
          plan: 'pro',
          graceEndsAt: periodEnd.toISOString(),
          billingExempt: false,
          open: true,
        },
        ecommerceClosed: true,
        ecommerceOpen: false,
        crmClosed: true,
        ended: { deals: 402, store: 402, catalog: 402, publicStore: 404, publicCatalog: 404 },
      },
    );
  });

  it('sin currentPeriodEnd el producto omitido no sigue active: el ciclo siguiente le corta el acceso', async () => {
    const preapprovalId = unique('pre_combo');
    const paid = quote({ items: COMBO, extraAgents: 0 });
    const crmOnly = quote({ items: CRM_ONLY, extraAgents: 0 });
    const state: MpState = {
      preapprovalId,
      status: 'authorized',
      amount: paid.total,
      nextPaymentDate: null,
      payments: [
        {
          id: unique('pay'),
          status: 'approved',
          amount: paid.total,
          date: new Date().toISOString(),
        },
      ],
      chargedAmounts: [],
    };
    const fetchImpl = mpFetch(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Cambio Sin Periodo');
    const slug = await seedPaidCombo(tenantId, email, preapprovalId, null);
    const started = Date.now();

    const change = await app.inject({
      method: 'POST',
      url: '/billing/change',
      headers: { authorization: `Bearer ${token}` },
      payload: { items: CRM_ONLY, extraAgents: 0 },
    });
    const finished = Date.now();
    assert.equal(change.statusCode, 200, change.body);
    const omitted = await productRow(tenantId, 'ecommerce');

    const webhook = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: preapprovalId } },
    });
    assert.equal(webhook.statusCode, 200, webhook.body);
    await runBillingCycle(new Date(finished + 5000));
    const afterCycle = await productRow(tenantId, 'ecommerce');
    const ended = await routeCodes(app, token, slug);

    assert.equal(state.chargedAmounts[0], crmOnly.total);
    assert.equal(omitted.status, 'past_due');
    assert.equal(omitted.plan, 'pro');
    assert.ok(omitted.graceEndsAt);
    const grace = new Date(omitted.graceEndsAt).getTime();
    assert.ok(grace >= started - 1000 && grace <= finished + 1000);
    assert.equal(closedStatus(afterCycle.status), true);
    assert.equal(afterCycle.open, false);
    assert.deepEqual(ended, {
      deals: 200,
      store: 402,
      catalog: 402,
      publicStore: 404,
      publicCatalog: 404,
    });
  });

  it('reemplazar una suscripción pausada por un plan sin e-commerce no deja la tienda activa', async () => {
    const preapprovalId = unique('pre_combo');
    const periodEnd = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000);
    const paid = quote({ items: COMBO, extraAgents: 0 });
    const crmOnly = quote({ items: CRM_ONLY, extraAgents: 0 });
    const state: MpState = {
      preapprovalId,
      status: 'paused',
      amount: paid.total,
      nextPaymentDate: periodEnd.toISOString(),
      payments: [],
      chargedAmounts: [],
    };
    const fetchImpl = mpFetch(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Pausa Y Reemplazo');
    const slug = await seedPaidCombo(tenantId, email, preapprovalId, periodEnd);
    const headers = { authorization: `Bearer ${token}` };

    const paused = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: preapprovalId } },
    });
    assert.equal(paused.statusCode, 200, paused.body);
    const whilePaused = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(whilePaused.status, 'paused');
    assert.equal((await productRow(tenantId, 'ecommerce')).status, 'active');

    const subscribe = await app.inject({
      method: 'POST',
      url: '/billing/subscribe',
      headers,
      payload: { items: CRM_ONLY, extraAgents: 0 },
    });
    assert.equal(subscribe.statusCode, 200, subscribe.body);
    const afterSubscribe = await productRow(tenantId, 'ecommerce');
    const replacementId = state.preapprovalId;

    state.status = 'authorized';
    state.payments = [
      {
        id: unique('pay'),
        status: 'approved',
        amount: crmOnly.total,
        date: new Date().toISOString(),
      },
    ];
    const webhook = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: replacementId } },
    });
    assert.equal(webhook.statusCode, 200, webhook.body);
    await processBillingCycle();
    const afterSync = await productRow(tenantId, 'ecommerce');
    const crm = await productRow(tenantId, 'crm');

    await runBillingCycle(new Date(periodEnd.getTime() + 1000));
    const afterCycle = await productRow(tenantId, 'ecommerce');
    const ended = await routeCodes(app, token, slug);
    const subscription = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });

    assert.deepEqual(
      {
        chargedAmounts: state.chargedAmounts,
        subscriptionAmount: subscription.amount,
        items: subscription.items,
        afterSubscribe,
        afterSync,
        crm: { status: crm.status, plan: crm.plan },
        ecommerceClosedAfterPeriod: closedStatus(afterCycle.status),
        ended,
      },
      {
        chargedAmounts: [crmOnly.total],
        subscriptionAmount: crmOnly.total,
        items: CRM_ONLY,
        afterSubscribe: {
          status: 'past_due',
          plan: 'pro',
          graceEndsAt: periodEnd.toISOString(),
          billingExempt: false,
          open: true,
        },
        afterSync: {
          status: 'past_due',
          plan: 'pro',
          graceEndsAt: periodEnd.toISOString(),
          billingExempt: false,
          open: true,
        },
        crm: { status: 'active', plan: 'inicial' },
        ecommerceClosedAfterPeriod: true,
        ended: { deals: 200, store: 402, catalog: 402, publicStore: 404, publicCatalog: 404 },
      },
    );
  });

  it('bajar de plan sin sacar productos no marca past_due ni corta la tienda', async () => {
    const preapprovalId = unique('pre_combo');
    const periodEnd = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
    const paid = quote({ items: COMBO, extraAgents: 0 });
    const cheaper = quote({ items: CHEAPER_COMBO, extraAgents: 0 });
    const state: MpState = {
      preapprovalId,
      status: 'authorized',
      amount: paid.total,
      nextPaymentDate: periodEnd.toISOString(),
      payments: [
        {
          id: unique('pay'),
          status: 'approved',
          amount: paid.total,
          date: new Date().toISOString(),
        },
      ],
      chargedAmounts: [],
    };
    const fetchImpl = mpFetch(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Cambio De Plan');
    const slug = await seedPaidCombo(tenantId, email, preapprovalId, periodEnd);

    const change = await app.inject({
      method: 'POST',
      url: '/billing/change',
      headers: { authorization: `Bearer ${token}` },
      payload: { items: CHEAPER_COMBO, extraAgents: 0 },
    });
    assert.equal(change.statusCode, 200, change.body);
    await processBillingCycle();
    await runBillingCycle(new Date(periodEnd.getTime() + 1000));

    assert.deepEqual(state.chargedAmounts, [cheaper.total]);
    assert.deepEqual(await productRow(tenantId, 'ecommerce'), {
      status: 'active',
      plan: 'pro',
      graceEndsAt: null,
      billingExempt: false,
      open: true,
    });
    assert.deepEqual(await productRow(tenantId, 'crm'), {
      status: 'active',
      plan: 'inicial',
      graceEndsAt: null,
      billingExempt: false,
      open: true,
    });
    assert.deepEqual(await routeCodes(app, token, slug), {
      deals: 200,
      store: 200,
      catalog: 200,
      publicStore: 200,
      publicCatalog: 200,
    });
  });

  it('un e-commerce billingExempt omitido sigue activo después del cambio, del sync y del ciclo', async () => {
    const preapprovalId = unique('pre_combo');
    const periodEnd = new Date(Date.now() - 60 * 60 * 1000);
    const paid = quote({ items: COMBO, extraAgents: 0 });
    const crmOnly = quote({ items: CRM_ONLY, extraAgents: 0 });
    const state: MpState = {
      preapprovalId,
      status: 'authorized',
      amount: paid.total,
      nextPaymentDate: periodEnd.toISOString(),
      payments: [
        {
          id: unique('pay'),
          status: 'approved',
          amount: paid.total,
          date: new Date(periodEnd.getTime() - 60 * 60 * 1000).toISOString(),
        },
      ],
      chargedAmounts: [],
    };
    const fetchImpl = mpFetch(state);
    setBillingMpFetch(fetchImpl);
    app = await buildTestApp(fetchImpl);
    const { token, email, tenantId } = await registerTenant(app, 'Ecommerce Exento');
    const slug = await seedPaidCombo(tenantId, email, preapprovalId, periodEnd, {
      billingExempt: true,
    });

    const change = await app.inject({
      method: 'POST',
      url: '/billing/change',
      headers: { authorization: `Bearer ${token}` },
      payload: { items: CRM_ONLY, extraAgents: 0 },
    });
    assert.equal(change.statusCode, 200, change.body);
    const webhook = await app.inject({
      method: 'POST',
      url: '/public/mp/subscription-webhook',
      payload: { data: { id: preapprovalId } },
    });
    assert.equal(webhook.statusCode, 200, webhook.body);
    await processBillingCycle();
    await runBillingCycle(new Date(Date.now() + 5000));

    assert.deepEqual(state.chargedAmounts, [crmOnly.total]);
    assert.deepEqual(await productRow(tenantId, 'ecommerce'), {
      status: 'active',
      plan: 'pro',
      graceEndsAt: null,
      billingExempt: true,
      open: true,
    });
    assert.equal((await routeCodes(app, token, slug)).store, 200);
    assert.equal((await routeCodes(app, token, slug)).publicStore, 200);
  });
});
