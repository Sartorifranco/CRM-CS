import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET!, logger: false });
}

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = `${unique(companyName.replace(/\s+/g, '').toLowerCase())}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { companyName, name: 'Admin', email, password: TEST_PASSWORD, acceptedTerms: true },
  });
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const body = res.json<{ token: string }>();
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { token: body.token, email, tenantId: user.tenantId, userId: user.id };
}

async function addAgent(app: FastifyInstance, tenantId: string, name: string) {
  const email = `${unique(name.replace(/\s+/g, '').toLowerCase())}@example.com`;
  const user = await prisma.user.create({
    data: { tenantId, email, name, role: 'agent', passwordHash: 'no-se-usa-en-el-test' },
  });
  const res = await app.inject({
    method: 'POST',
    url: '/auth/dev-token',
    payload: { tenantId, userId: user.id },
  });
  assert.equal(res.statusCode, 200, `dev-token falló: ${res.body}`);
  return { token: res.json<{ token: string }>().token, userId: user.id };
}

interface PaymentView {
  configured: boolean;
  provider: string;
  last4: string | null;
}

describe('integración de pagos (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('arranca sin configurar, guarda el token y solo expone los últimos 4 caracteres', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Pagos Config');
    const auth = { authorization: `Bearer ${admin.token}` };

    const empty = await app.inject({ method: 'GET', url: '/payment-integration', headers: auth });
    assert.equal(empty.statusCode, 200, empty.body);
    assert.deepEqual(empty.json<PaymentView>(), {
      configured: false,
      provider: 'mercadopago',
      last4: null,
    });

    const saved = await app.inject({
      method: 'PUT',
      url: '/payment-integration',
      headers: auth,
      payload: { accessToken: '  APP_USR-1234567890-abcd  ' },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json<PaymentView>(), {
      configured: true,
      provider: 'mercadopago',
      last4: 'abcd',
    });
    assert.ok(!saved.body.includes('APP_USR'));

    const read = await app.inject({ method: 'GET', url: '/payment-integration', headers: auth });
    assert.equal(read.json<PaymentView>().last4, 'abcd');
    assert.ok(!read.body.includes('APP_USR'));

    const stored = await prisma.paymentIntegration.findUniqueOrThrow({
      where: { tenantId: admin.tenantId },
    });
    assert.equal(stored.accessToken, 'APP_USR-1234567890-abcd');

    const replaced = await app.inject({
      method: 'PUT',
      url: '/payment-integration',
      headers: auth,
      payload: { accessToken: 'APP_USR-otro-token-wxyz' },
    });
    assert.equal(replaced.json<PaymentView>().last4, 'wxyz');
    assert.equal(await prisma.paymentIntegration.count({ where: { tenantId: admin.tenantId } }), 1);

    const blank = await app.inject({
      method: 'PUT',
      url: '/payment-integration',
      headers: auth,
      payload: { accessToken: '   ' },
    });
    assert.equal(blank.statusCode, 400, blank.body);
  });

  it('solo un admin puede guardar el token', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Pagos Roles');
    const agent = await addAgent(app, admin.tenantId, 'Agente Pagos');

    const denied = await app.inject({
      method: 'PUT',
      url: '/payment-integration',
      headers: { authorization: `Bearer ${agent.token}` },
      payload: { accessToken: 'APP_USR-token-agente' },
    });
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(await prisma.paymentIntegration.count({ where: { tenantId: admin.tenantId } }), 0);

    const read = await app.inject({
      method: 'GET',
      url: '/payment-integration',
      headers: { authorization: `Bearer ${agent.token}` },
    });
    assert.equal(read.statusCode, 200, read.body);
  });

  it('aísla la configuración por tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Pagos Tenant A');
    const tenantB = await registerTenant(app, 'Pagos Tenant B');

    const saved = await app.inject({
      method: 'PUT',
      url: '/payment-integration',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: { accessToken: 'APP_USR-solo-de-b-1111' },
    });
    assert.equal(saved.statusCode, 200, saved.body);

    const read = await app.inject({
      method: 'GET',
      url: '/payment-integration',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.deepEqual(read.json<PaymentView>(), {
      configured: false,
      provider: 'mercadopago',
      last4: null,
    });
  });
});
