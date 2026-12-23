import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import bcrypt from 'bcryptjs';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { TEST_PASSWORD } from '../test-support/passwords';

/**
 * Tests de integración del núcleo multi-producto.
 * Requieren DATABASE_URL (crm-test-pg en el puerto 5433).
 */

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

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

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({
    jwtSecret: process.env.JWT_SECRET!,
    logger: false,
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

async function createSuperAdmin(name: string) {
  const email = `${unique(name.replace(/\s+/g, '').toLowerCase())}@example.com`;
  const password = TEST_PASSWORD;
  const passwordHash = await bcrypt.hash(password, 10);
  await prisma.superAdmin.create({
    data: { email, passwordHash, name },
  });
  return { email, password };
}

async function loginSuperAdmin(app: FastifyInstance, email: string, password: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/superadmin/auth/login',
    payload: { email, password },
  });
  assert.equal(res.statusCode, 200, `login de super admin falló: ${res.body}`);
  return res.json<{ token: string }>().token;
}

describe('products (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('al registrarse el tenant nace con CRM en trialing', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Nace Crm');

    const row = await prisma.tenantProduct.findUniqueOrThrow({
      where: { tenantId_product: { tenantId, product: 'crm' } },
    });
    assert.equal(row.status, 'trialing');
    assert.ok(row.trialEndsAt);

    const list = await app.inject({
      method: 'GET',
      url: '/products',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    const crm = list
      .json<{ products: Array<{ id: string; status: string | null }> }>()
      .products.find((p) => p.id === 'crm');
    assert.ok(crm);
    assert.equal(crm.status, 'trialing');
  });

  it('CRM canceled/expired bloquea deals y conversaciones con 402', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Crm Canceled');
    const auth = { authorization: `Bearer ${token}` };

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: { status: 'canceled' },
    });

    const deals = await app.inject({
      method: 'GET',
      url: '/deals',
      headers: auth,
    });
    assert.equal(deals.statusCode, 402, deals.body);
    const dealsBody = deals.json<{ error: string; product: string; status: string }>();
    assert.equal(dealsBody.error, 'product_inactive');
    assert.equal(dealsBody.product, 'crm');
    assert.equal(dealsBody.status, 'canceled');

    const conversations = await app.inject({
      method: 'GET',
      url: '/conversations',
      headers: auth,
    });
    assert.equal(conversations.statusCode, 402, conversations.body);
  });

  it('super admin habilita ecommerce y aparece en GET /products', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Pilot Ecommerce');
    const admin = await createSuperAdmin('Pilot');
    const superToken = await loginSuperAdmin(app, admin.email, admin.password);

    const put = await app.inject({
      method: 'PUT',
      url: `/superadmin/tenants/${tenantId}/products/ecommerce`,
      headers: { authorization: `Bearer ${superToken}` },
      payload: { status: 'active', trialEndsAt: null },
    });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json<{ product: string; status: string }>().product, 'ecommerce');
    assert.equal(put.json<{ status: string }>().status, 'active');

    const list = await app.inject({
      method: 'GET',
      url: '/products',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    const ecommerce = list
      .json<{ products: Array<{ id: string; status: string | null }> }>()
      .products.find((p) => p.id === 'ecommerce');
    assert.ok(ecommerce);
    assert.equal(ecommerce.status, 'active');

    const extend = await app.inject({
      method: 'PUT',
      url: `/superadmin/tenants/${tenantId}/products/crm`,
      headers: { authorization: `Bearer ${superToken}` },
      payload: { extendTrialDays: 7, billingExempt: true },
    });
    assert.equal(extend.statusCode, 200, extend.body);
    assert.equal(extend.json<{ billingExempt: boolean }>().billingExempt, true);
    assert.ok(extend.json<{ trialEndsAt: string }>().trialEndsAt);

    const detail = await app.inject({
      method: 'GET',
      url: `/superadmin/tenants/${tenantId}`,
      headers: { authorization: `Bearer ${superToken}` },
    });
    assert.equal(detail.statusCode, 200, detail.body);
    const products = detail.json<{
      products: Array<{ product: string; status: string; billingExempt: boolean }>;
    }>().products;
    assert.ok(products.some((p) => p.product === 'crm' && p.billingExempt));
    assert.ok(products.some((p) => p.product === 'ecommerce' && p.status === 'active'));
  });

  it('sync authorized deja crm en active', async () => {
    const { setBillingMpFetch, syncSubscription } = await import('./billing-sync');
    const preapprovalId = unique('preapp');
    const mpFetch = async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/preapproval/') && method === 'GET') {
        return new Response(
          JSON.stringify({
            id: preapprovalId,
            status: 'authorized',
            next_payment_date: '2026-12-19T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/authorized_payments/search')) {
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };
    process.env.MP_PLATFORM_ACCESS_TOKEN = 'TEST-TOKEN';

    app = await buildTestApp();
    setBillingMpFetch(mpFetch);
    const { tenantId } = await registerTenant(app, 'Webhook Crm Active');

    await prisma.subscription.create({
      data: {
        tenantId,
        mpPreapprovalId: preapprovalId,
        mpStatus: 'pending',
        status: 'pending',
        amount: 55_000,
        items: [{ product: 'crm', plan: 'crecimiento' }],
        payerEmail: 'x@example.com',
      },
    });

    await syncSubscription(tenantId);
    setBillingMpFetch(null);

    const after = await prisma.tenantProduct.findUniqueOrThrow({
      where: { tenantId_product: { tenantId, product: 'crm' } },
    });
    assert.equal(after.status, 'active');
    assert.equal(after.plan, 'crecimiento');
  });
});
