import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import bcrypt from 'bcryptjs';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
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

function jwtPayload(token: string): Record<string, unknown> {
  const part = token.split('.')[1];
  assert.ok(part);
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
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

async function createSuperAdmin(name: string) {
  const email = `${unique(name.replace(/\s+/g, '').toLowerCase())}@example.com`;
  const password = TEST_PASSWORD;
  const passwordHash = await bcrypt.hash(password, 10);
  const superAdmin = await prisma.superAdmin.create({
    data: { email, passwordHash, name },
  });
  return { email, password, id: superAdmin.id };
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

describe('super admin (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('el login busca en SuperAdmin y firma un token sin tenantId ni userId', async () => {
    app = await buildTestApp();
    const admin = await createSuperAdmin('Dueño');

    const wrong = await app.inject({
      method: 'POST',
      url: '/superadmin/auth/login',
      payload: { email: admin.email, password: 'no-es-la-clave' },
    });
    assert.equal(wrong.statusCode, 401);

    const token = await loginSuperAdmin(app, admin.email.toUpperCase(), admin.password);
    const payload = jwtPayload(token);
    assert.equal(payload.superAdminId, admin.id);
    assert.equal(payload.tenantId, undefined);
    assert.equal(payload.userId, undefined);
  });

  it('un token de tenant no entra a /superadmin y un token de super admin no entra a rutas de tenant', async () => {
    app = await buildTestApp();
    const tenant = await registerTenant(app, 'Aislado');
    const admin = await createSuperAdmin('Aislado');
    const superToken = await loginSuperAdmin(app, admin.email, admin.password);

    for (const url of [
      '/superadmin/tenants',
      `/superadmin/tenants/${tenant.tenantId}`,
      `/superadmin/tenants/${tenant.tenantId}/suspend`,
      `/superadmin/tenants/${tenant.tenantId}/unsuspend`,
    ]) {
      const method = url.endsWith('/suspend') || url.endsWith('/unsuspend') ? 'PUT' : 'GET';
      const denied: LightMyRequestResponse = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${tenant.token}` },
      });
      assert.equal(denied.statusCode, 401, `${url} aceptó un token de tenant: ${denied.body}`);
    }

    for (const url of ['/conversations', '/team', '/billing/status']) {
      const denied: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${superToken}` },
      });
      assert.equal(denied.statusCode, 401, `${url} aceptó un token de super admin: ${denied.body}`);
    }
  });

  it('lista tenants de empresas distintas, con suscripción y conteos', async () => {
    app = await buildTestApp();
    const alpha = await registerTenant(app, 'Alpha SA');
    const beta = await registerTenant(app, 'Beta SA');
    const admin = await createSuperAdmin('Lista');
    const superToken = await loginSuperAdmin(app, admin.email, admin.password);

    const channel = await prisma.channel.create({
      data: { tenantId: alpha.tenantId, type: 'email', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: {
        tenantId: alpha.tenantId,
        channelId: channel.id,
        externalId: unique('549351'),
        name: 'Contacto Alpha',
      },
    });
    await prisma.conversation.create({
      data: {
        tenantId: alpha.tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'bot',
      },
    });
    await prisma.subscription.create({
      data: {
        tenantId: alpha.tenantId,
        mpPreapprovalId: unique('preapp'),
        mpStatus: 'authorized',
        status: 'authorized',
        amount: 355_000,
        items: [{ product: 'crm', plan: 'escala' }],
        payerEmail: 'alpha@example.com',
      },
    });

    const list = await app.inject({
      method: 'GET',
      url: '/superadmin/tenants',
      headers: { authorization: `Bearer ${superToken}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    const tenants = list.json<
      Array<{
        id: string;
        subscriptionStatus: string | null;
        userCount: number;
        conversationCount: number;
      }>
    >();
    const listedAlpha = tenants.find((tenant) => tenant.id === alpha.tenantId);
    const listedBeta = tenants.find((tenant) => tenant.id === beta.tenantId);
    assert.ok(listedAlpha, 'no apareció el tenant Alpha');
    assert.ok(listedBeta, 'no apareció el tenant Beta');
    assert.equal(listedAlpha.subscriptionStatus, 'authorized');
    assert.equal(listedAlpha.userCount, 1);
    assert.equal(listedAlpha.conversationCount, 1);
    assert.equal(listedBeta.subscriptionStatus, null);
    assert.equal(listedBeta.userCount, 1);
    assert.equal(listedBeta.conversationCount, 0);

    const detail = await app.inject({
      method: 'GET',
      url: `/superadmin/tenants/${alpha.tenantId}`,
      headers: { authorization: `Bearer ${superToken}` },
    });
    assert.equal(detail.statusCode, 200, detail.body);
    const body = detail.json<{
      users: Array<{ email: string; role: string }>;
      subscription: { status: string; amount: number; items: Array<{ product: string; plan: string }> } | null;
      channels: Array<{ type: string; status: string; config?: unknown }>;
    }>();
    assert.ok(body.users.some((user) => user.email === alpha.email && user.role === 'admin'));
    assert.equal(body.subscription?.status, 'authorized');
    assert.equal(body.subscription?.amount, 355_000);
    assert.ok(body.subscription?.items.some((item) => item.product === 'crm' && item.plan === 'escala'));
    assert.equal(body.channels.length, 1);
    assert.equal(body.channels[0]?.type, 'email');
    assert.equal(body.channels[0]?.status, 'connected');
    assert.equal(body.channels[0]?.config, undefined);
  });

  it('suspender corta las rutas del tenant y reactivar las vuelve a habilitar', async () => {
    app = await buildTestApp();
    const suspendedTenant = await registerTenant(app, 'Suspendida');
    const otherTenant = await registerTenant(app, 'Activa');
    const admin = await createSuperAdmin('Suspensión');
    const superToken = await loginSuperAdmin(app, admin.email, admin.password);
    const auth = { authorization: `Bearer ${superToken}` };

    const before = await app.inject({
      method: 'GET',
      url: '/conversations',
      headers: { authorization: `Bearer ${suspendedTenant.token}` },
    });
    assert.equal(before.statusCode, 200, before.body);

    const suspend = await app.inject({
      method: 'PUT',
      url: `/superadmin/tenants/${suspendedTenant.tenantId}/suspend`,
      headers: auth,
    });
    assert.equal(suspend.statusCode, 200, suspend.body);
    assert.equal(suspend.json<{ suspended: boolean }>().suspended, true);

    const blocked = await app.inject({
      method: 'GET',
      url: '/conversations',
      headers: { authorization: `Bearer ${suspendedTenant.token}` },
    });
    assert.equal(blocked.statusCode, 403, blocked.body);
    assert.deepEqual(blocked.json(), {
      error: 'tenant_suspended',
      message: 'Esta cuenta está suspendida. Contactá a soporte.',
    });

    const otherStillWorks = await app.inject({
      method: 'GET',
      url: '/conversations',
      headers: { authorization: `Bearer ${otherTenant.token}` },
    });
    assert.equal(otherStillWorks.statusCode, 200, otherStillWorks.body);

    const unsuspend = await app.inject({
      method: 'PUT',
      url: `/superadmin/tenants/${suspendedTenant.tenantId}/unsuspend`,
      headers: auth,
    });
    assert.equal(unsuspend.statusCode, 200, unsuspend.body);
    assert.equal(unsuspend.json<{ suspended: boolean }>().suspended, false);

    const after = await app.inject({
      method: 'GET',
      url: '/conversations',
      headers: { authorization: `Bearer ${suspendedTenant.token}` },
    });
    assert.equal(after.statusCode, 200, after.body);
  });

  it('productos: extender prueba, bonificar y no degradar un producto activo', async () => {
    app = await buildTestApp();
    const tenant = await registerTenant(app, 'Super Producto');
    const admin = await createSuperAdmin('Super Producto');
    const auth = { authorization: `Bearer ${await loginSuperAdmin(app, admin.email, admin.password)}` };
    const url = `/superadmin/tenants/${tenant.tenantId}/products/crm`;

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId: tenant.tenantId, product: 'crm' } },
      data: { status: 'expired', trialEndsAt: new Date(Date.now() - 1000) },
    });
    const extended = await app.inject({
      method: 'PUT',
      url,
      headers: auth,
      payload: { extendTrialDays: 7 },
    });
    assert.equal(extended.statusCode, 200, extended.body);
    const body = extended.json<{ status: string; trialEndsAt: string; billingExempt: boolean }>();
    assert.equal(body.status, 'trialing');
    const days = (new Date(body.trialEndsAt).getTime() - Date.now()) / 86_400_000;
    assert.ok(days > 6.9 && days < 7.1, `días: ${days}`);

    const exempt = await app.inject({
      method: 'PUT',
      url,
      headers: auth,
      payload: { billingExempt: true },
    });
    assert.equal(exempt.statusCode, 200, exempt.body);
    assert.equal(exempt.json<{ billingExempt: boolean }>().billingExempt, true);

    await prisma.tenantProduct.update({
      where: { tenantId_product: { tenantId: tenant.tenantId, product: 'crm' } },
      data: { status: 'active' },
    });
    const blocked = await app.inject({
      method: 'PUT',
      url,
      headers: auth,
      payload: { extendTrialDays: 7 },
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    const stillActive = await prisma.tenantProduct.findUniqueOrThrow({
      where: { tenantId_product: { tenantId: tenant.tenantId, product: 'crm' } },
    });
    assert.equal(stillActive.status, 'active');

    const audit = await prisma.auditLog.findFirst({
      where: { tenantId: tenant.tenantId, action: 'superadmin.product_updated' },
    });
    assert.ok(audit);
  });
});
