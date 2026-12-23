/**
 * Tests de integración del estado de onboarding por tenant.
 * Requieren DATABASE_URL (crm-test-pg en el puerto 5433) y REDIS_URL.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({
    jwtSecret: process.env.JWT_SECRET!,
    logger: false,
  });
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

interface OnboardingBody {
  status: string;
  step: number;
  completedAt: string | null;
  canEdit: boolean;
  checks: {
    businessInfo: boolean;
    channelConnected: boolean;
  };
}

describe('onboarding (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('tenant recién registrado: pending, step 1, canEdit true, checks en false', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Onboarding Nuevo');

    const res = await app.inject({
      method: 'GET',
      url: '/onboarding',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json<OnboardingBody>(), {
      status: 'pending',
      step: 1,
      completedAt: null,
      canEdit: true,
      checks: { businessInfo: false, channelConnected: false },
    });
  });

  it('admin avanza a step 2, completa y vuelve a pending', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Onboarding Avance');
    const auth = { authorization: `Bearer ${admin.token}` };

    const step2 = await app.inject({
      method: 'PUT',
      url: '/onboarding',
      headers: auth,
      payload: { step: 2 },
    });
    assert.equal(step2.statusCode, 200, step2.body);
    const afterStep = step2.json<OnboardingBody>();
    assert.equal(afterStep.step, 2);
    assert.equal(afterStep.status, 'pending');
    assert.equal(afterStep.completedAt, null);

    const completed = await app.inject({
      method: 'PUT',
      url: '/onboarding',
      headers: auth,
      payload: { status: 'completed' },
    });
    assert.equal(completed.statusCode, 200, completed.body);
    const afterComplete = completed.json<OnboardingBody>();
    assert.equal(afterComplete.status, 'completed');
    assert.equal(afterComplete.step, 2);
    assert.ok(afterComplete.completedAt, 'completedAt no debe ser nulo');

    const audit = await prisma.auditLog.findFirst({
      where: {
        tenantId: admin.tenantId,
        action: 'onboarding.completed',
        entityType: 'tenant',
        entityId: admin.tenantId,
      },
    });
    assert.ok(audit, 'debe registrar auditoría onboarding.completed');

    const pending = await app.inject({
      method: 'PUT',
      url: '/onboarding',
      headers: auth,
      payload: { status: 'pending' },
    });
    assert.equal(pending.statusCode, 200, pending.body);
    const afterPending = pending.json<OnboardingBody>();
    assert.equal(afterPending.status, 'pending');
    assert.equal(afterPending.completedAt, null);
  });

  it('miembro no admin: canEdit false en GET y 403 en PUT', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Onboarding Miembro');
    const agent = await addAgent(app, admin.tenantId, 'Agente Onboarding');

    const get = await app.inject({
      method: 'GET',
      url: '/onboarding',
      headers: { authorization: `Bearer ${agent.token}` },
    });
    assert.equal(get.statusCode, 200, get.body);
    assert.equal(get.json<OnboardingBody>().canEdit, false);

    const put = await app.inject({
      method: 'PUT',
      url: '/onboarding',
      headers: { authorization: `Bearer ${agent.token}` },
      payload: { step: 3 },
    });
    assert.equal(put.statusCode, 403, put.body);
    assert.equal(put.json<{ error: string }>().error, 'forbidden');
  });

  it('aislamiento: el PUT de un tenant no cambia el de otro', async () => {
    app = await buildTestApp();
    const a = await registerTenant(app, 'Onboarding A');
    const b = await registerTenant(app, 'Onboarding B');

    const putA = await app.inject({
      method: 'PUT',
      url: '/onboarding',
      headers: { authorization: `Bearer ${a.token}` },
      payload: { step: 3, status: 'completed' },
    });
    assert.equal(putA.statusCode, 200, putA.body);
    assert.equal(putA.json<OnboardingBody>().step, 3);
    assert.equal(putA.json<OnboardingBody>().status, 'completed');

    const getB = await app.inject({
      method: 'GET',
      url: '/onboarding',
      headers: { authorization: `Bearer ${b.token}` },
    });
    assert.equal(getB.statusCode, 200, getB.body);
    assert.deepEqual(getB.json<OnboardingBody>(), {
      status: 'pending',
      step: 1,
      completedAt: null,
      canEdit: true,
      checks: { businessInfo: false, channelConnected: false },
    });
  });

  it('checks reflejan businessInfo cargado y canal conectado', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Onboarding Checks');
    const auth = { authorization: `Bearer ${admin.token}` };

    await prisma.tenant.update({
      where: { id: admin.tenantId },
      data: { businessInfo: { rubro: 'Peluquería' } },
    });

    const withInfo = await app.inject({
      method: 'GET',
      url: '/onboarding',
      headers: auth,
    });
    assert.equal(withInfo.statusCode, 200, withInfo.body);
    assert.equal(withInfo.json<OnboardingBody>().checks.businessInfo, true);
    assert.equal(withInfo.json<OnboardingBody>().checks.channelConnected, false);

    await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'whatsapp', status: 'connected', config: {} },
    });

    const withChannel = await app.inject({
      method: 'GET',
      url: '/onboarding',
      headers: auth,
    });
    assert.equal(withChannel.statusCode, 200, withChannel.body);
    assert.deepEqual(withChannel.json<OnboardingBody>().checks, {
      businessInfo: true,
      channelConnected: true,
    });
  });

  it('CRM inactivo → 402 product_inactive', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Onboarding Expired');
    const auth = { authorization: `Bearer ${token}` };

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId, product: 'crm' } },
      data: { status: 'expired' },
    });

    const get = await app.inject({ method: 'GET', url: '/onboarding', headers: auth });
    assert.equal(get.statusCode, 402, get.body);
    assert.equal(get.json<{ error: string }>().error, 'product_inactive');

    const put = await app.inject({
      method: 'PUT',
      url: '/onboarding',
      headers: auth,
      payload: { step: 2 },
    });
    assert.equal(put.statusCode, 402, put.body);
    assert.equal(put.json<{ error: string }>().error, 'product_inactive');
  });

  it('step fuera de 1–3 o body vacío → 400', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Onboarding Schema');
    const auth = { authorization: `Bearer ${admin.token}` };

    const badStep = await app.inject({
      method: 'PUT',
      url: '/onboarding',
      headers: auth,
      payload: { step: 4 },
    });
    assert.equal(badStep.statusCode, 400, badStep.body);

    const empty = await app.inject({
      method: 'PUT',
      url: '/onboarding',
      headers: auth,
      payload: {},
    });
    assert.equal(empty.statusCode, 400, empty.body);
  });
});
