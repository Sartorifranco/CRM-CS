import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import type { FetchLike } from '../lib/mercadopago';
import { syncSubscription } from '../platform/billing-sync';
import { CRM_PLANS } from '../platform/plans';
import { getAiReplyQueue } from '../queues/ai-reply';
import { TEST_PASSWORD } from '../test-support/passwords';

/**
 * Cupo de personas del equipo: `extraAgents` se cobra aparte y solo cuenta
 * cuando la suscripción está autorizada. Estos tests fallan mientras un
 * checkout pendiente (o un preapproval cancelado/pausado) suma esos asientos
 * y deja invitar por encima del plan.
 *
 * Requieren DATABASE_URL y REDIS_URL.
 *
 * No cubre POST /billing/change: ese endpoint exige status authorized y
 * actualiza el monto en Mercado Pago antes de guardar extraAgents
 * (apps/backend/src/routes/billing.ts). No es el mismo fallo de un checkout
 * impago. Subscription.status `past_due` no lo escribe ningún camino del
 * producto; tampoco se prueba.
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

const PLAN_CAP = CRM_PLANS.inicial.limits.agents!;
const TRIAL_CAP = CRM_PLANS.escala.limits.agents!;
const UNPAID_EXTRAS = 20;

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

interface MpState {
  preapprovalId: string;
  status: string;
  payments: Array<{ id: string; status: string; amount: number }>;
}

/**
 * Stand-in de la API de preapproval. El alta responde pending (el checkout
 * todavía no se pagó). GET/PUT reflejan `state`, que el test mueve a
 * authorized, cancelled o paused. No hay cobro salvo que el test cargue
 * `payments`.
 */
function mpFetch(state: MpState): FetchLike {
  return async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const target = String(url);
    if (method === 'POST' && target.endsWith('/preapproval')) {
      state.status = 'pending';
      state.payments = [];
      return jsonResponse(201, {
        id: state.preapprovalId,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        status: 'pending',
      });
    }
    if (method === 'GET' && target.includes('/preapproval/')) {
      return jsonResponse(200, {
        id: state.preapprovalId,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
        next_payment_date: '2026-12-19T00:00:00.000Z',
        auto_recurring: { transaction_amount: 1 },
      });
    }
    if (method === 'PUT' && target.includes('/preapproval/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { status?: string };
      if (typeof body.status === 'string') {
        state.status = body.status;
      }
      return jsonResponse(200, {
        id: state.preapprovalId,
        status: state.status,
        init_point: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${state.preapprovalId}`,
      });
    }
    if (target.includes('/authorized_payments/search')) {
      return jsonResponse(200, {
        results: state.payments.map((payment) => ({
          id: payment.id,
          status: payment.status,
          transaction_amount: payment.amount,
          date_created: new Date().toISOString(),
        })),
      });
    }
    return jsonResponse(404, { message: `unexpected ${method} ${target}` });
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
      password: TEST_PASSWORD,
      acceptedTerms: true,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const token = res.json<{ token: string }>().token;
  return { token, email, tenantId: tenantIdFromToken(token) };
}

async function seatView(app: FastifyInstance, token: string) {
  const res = await app.inject({
    method: 'GET',
    url: '/billing/status',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json<{
    products: Array<{ product: string; status: string; plan: string | null; limits: { agents?: number } }>;
    subscription: { status: string; extraAgents: number } | null;
    usage: { agents: number; agentsLimit: number };
  }>();
  const crm = body.products.find((product) => product.product === 'crm');
  assert.ok(crm);
  return { body, crm };
}

async function subscribe(
  app: FastifyInstance,
  token: string,
  extraAgents: number,
  plan = 'inicial',
) {
  const res = await app.inject({
    method: 'POST',
    url: '/billing/subscribe',
    headers: { authorization: `Bearer ${token}` },
    payload: { items: [{ product: 'crm', plan }], extraAgents },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.json<{ initPoint: string }>().initPoint, /^https:\/\/www\.mercadopago\.com/);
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

describe('extraAgents impagos no suben el cupo del equipo', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await getAiReplyQueue().close();
  });

  it('un checkout pendiente no deja invitar por encima del plan que sigue activo', async () => {
    const state: MpState = {
      preapprovalId: unique('pre'),
      status: 'pending',
      payments: [],
    };
    app = await buildTestApp(mpFetch(state));
    const { token, tenantId } = await registerTenant(app, unique('Plan activo'));

    await subscribe(app, token, 0);
    state.payments = [{ id: 'pay-inicial', status: 'approved', amount: 55_000 }];
    state.status = 'authorized';
    await syncSubscription(tenantId);

    const paid = await seatView(app, token);
    assert.equal(paid.crm.status, 'active');
    assert.equal(paid.crm.plan, 'inicial');
    assert.equal(paid.body.usage.agentsLimit, PLAN_CAP);

    const cancel = await app.inject({
      method: 'POST',
      url: '/billing/cancel',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(cancel.statusCode, 200, cancel.body);

    state.preapprovalId = unique('pre-impago');
    await subscribe(app, token, UNPAID_EXTRAS);
    await syncSubscription(tenantId);

    const pending = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(pending.status, 'pending');
    assert.notEqual(pending.status, 'authorized');

    const within = await invite(app, token, 'Dentro del plan');
    assert.equal(within.res.statusCode, 201, within.res.body);

    const overEmail = uniqueEmail('asiento-impago');
    const over = await app.inject({
      method: 'POST',
      url: '/team/invite',
      headers: { authorization: `Bearer ${token}` },
      payload: { email: overEmail, name: 'Asiento impago', role: 'agent' },
    });
    assert.equal(over.statusCode, 409, over.body);
    assert.equal(over.json<{ error: string }>().error, 'plan_limit_reached');
    assert.equal(await prisma.user.findUnique({ where: { email: overEmail } }), null);
    assert.equal(await prisma.user.count({ where: { tenantId } }), PLAN_CAP);

    const view = await seatView(app, token);
    assert.equal(view.crm.status, 'active');
    assert.equal(view.crm.plan, 'inicial');
    assert.equal(view.crm.limits.agents, PLAN_CAP);
    assert.equal(view.body.usage.agentsLimit, PLAN_CAP);
  });

  it('el cupo de la prueba no suma agentes extra de un checkout sin pagar', async () => {
    const state: MpState = {
      preapprovalId: unique('pre'),
      status: 'pending',
      payments: [],
    };
    app = await buildTestApp(mpFetch(state));
    const { token, tenantId } = await registerTenant(app, unique('Prueba'));

    await subscribe(app, token, UNPAID_EXTRAS);
    await syncSubscription(tenantId);

    const pending = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(pending.status, 'pending');

    const fillerHash = await import('bcryptjs').then((bcrypt) =>
      bcrypt.hash('placeholder-not-a-secret', 4),
    );
    const fillers = TRIAL_CAP - 1;
    await prisma.user.createMany({
      data: Array.from({ length: fillers }, (_, index) => ({
        tenantId,
        email: uniqueEmail(`filler${index}`),
        name: `Filler ${index}`,
        role: 'agent' as const,
        passwordHash: fillerHash,
      })),
    });
    assert.equal(await prisma.user.count({ where: { tenantId } }), TRIAL_CAP);

    const overEmail = uniqueEmail('extra-prueba');
    const over = await app.inject({
      method: 'POST',
      url: '/team/invite',
      headers: { authorization: `Bearer ${token}` },
      payload: { email: overEmail, name: 'Extra prueba', role: 'agent' },
    });
    assert.equal(over.statusCode, 409, over.body);
    assert.equal(over.json<{ error: string }>().error, 'plan_limit_reached');
    assert.equal(await prisma.user.findUnique({ where: { email: overEmail } }), null);

    const view = await seatView(app, token);
    assert.equal(view.crm.status, 'trialing');
    assert.equal(view.crm.plan, null);
    assert.equal(view.body.subscription?.status, 'pending');
    assert.equal(view.crm.limits.agents, TRIAL_CAP);
    assert.equal(view.body.usage.agentsLimit, TRIAL_CAP);
  });

  for (const mpStatus of ['cancelled', 'paused'] as const) {
    it(`un preapproval ${mpStatus} no deja invitar los asientos pedidos sin pagar`, async () => {
      const state: MpState = {
        preapprovalId: unique('pre'),
        status: 'pending',
        payments: [],
      };
      app = await buildTestApp(mpFetch(state));
      const { token, tenantId } = await registerTenant(app, unique(mpStatus));
      await prisma.tenantProduct.update({
        where: { tenantId_product: { tenantId, product: 'crm' } },
        data: { status: 'active', plan: 'inicial' },
      });

      await subscribe(app, token, UNPAID_EXTRAS);
      state.status = mpStatus;
      await syncSubscription(tenantId);

      const stored = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
      assert.equal(stored.status, mpStatus);
      assert.notEqual(stored.status, 'authorized');

      const within = await invite(app, token, 'Dentro');
      assert.equal(within.res.statusCode, 201, within.res.body);
      const over = await invite(app, token, 'Fuera');
      assert.equal(over.res.statusCode, 409, over.res.body);
      assert.equal(over.res.json<{ error: string }>().error, 'plan_limit_reached');
      assert.equal(await prisma.user.findUnique({ where: { email: over.email } }), null);

      const view = await seatView(app, token);
      assert.equal(view.crm.plan, 'inicial');
      assert.equal(view.crm.limits.agents, PLAN_CAP);
      assert.equal(view.body.usage.agentsLimit, PLAN_CAP);
    });
  }

  it('una suscripción autorizada sí suma los agentes extra y el invite frena en ese cupo', async () => {
    const state: MpState = {
      preapprovalId: unique('pre'),
      status: 'pending',
      payments: [],
    };
    app = await buildTestApp(mpFetch(state));
    const { token, tenantId } = await registerTenant(app, unique('Autorizada'));
    const extras = 1;

    await subscribe(app, token, extras);
    state.payments = [{ id: 'pay-extra', status: 'approved', amount: 74_000 }];
    state.status = 'authorized';
    await syncSubscription(tenantId);

    const cap = PLAN_CAP + extras;
    const view = await seatView(app, token);
    assert.equal(view.body.subscription?.status, 'authorized');
    assert.equal(view.crm.plan, 'inicial');
    assert.equal(view.crm.limits.agents, cap);
    assert.equal(view.body.usage.agentsLimit, cap);

    for (let index = 0; index < cap - 1; index += 1) {
      const created = await invite(app, token, `Pago ${index}`);
      assert.equal(created.res.statusCode, 201, created.res.body);
    }
    const over = await invite(app, token, 'Sobre el pago');
    assert.equal(over.res.statusCode, 409, over.res.body);
    assert.equal(over.res.json<{ error: string }>().error, 'plan_limit_reached');
    assert.equal(await prisma.user.findUnique({ where: { email: over.email } }), null);
  });

  it('change con la suscripción todavía pendiente no otorga asientos extra', async () => {
    const state: MpState = {
      preapprovalId: unique('pre'),
      status: 'pending',
      payments: [],
    };
    app = await buildTestApp(mpFetch(state));
    const { token, tenantId } = await registerTenant(app, unique('Change pendiente'));
    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: { status: 'active', plan: 'inicial' },
    });
    await subscribe(app, token, 0);

    const change = await app.inject({
      method: 'POST',
      url: '/billing/change',
      headers: { authorization: `Bearer ${token}` },
      payload: { items: [{ product: 'crm', plan: 'inicial' }], extraAgents: UNPAID_EXTRAS },
    });
    assert.equal(change.statusCode, 404, change.body);

    const stored = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
    assert.equal(stored.status, 'pending');
    assert.equal(stored.extraAgents, 0);
    const view = await seatView(app, token);
    assert.equal(view.body.usage.agentsLimit, PLAN_CAP);
  });
});
