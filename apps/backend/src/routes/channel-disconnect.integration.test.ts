import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { getWhatsAppConnectQueue } from '../queues/whatsapp';
import { TEST_PASSWORD } from '../test-support/passwords';

// Estos tests son los únicos del suite que encolan jobs reales (connect/disconnect
// de WhatsApp), lo que abre una conexión Redis a nivel de módulo (singleton en
// queues/whatsapp.ts) que nunca se cierra sola: sin esto, el proceso de test
// queda colgado indefinidamente después de "ok" en vez de salir.
after(async () => {
  await getWhatsAppConnectQueue().close();
});

/**
 * Tests de integración contra Postgres + Redis reales (requieren DATABASE_URL
 * y REDIS_URL; ver .github/workflows/ci.yml o docker compose localmente).
 */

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
  return { token: body.token, email, tenantId: user.tenantId };
}

describe('desconexión de canales: WhatsApp y Email (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('desconectar WhatsApp sin canal existente devuelve 404', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'WA Sin Canal');

    const res = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/disconnect',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json<{ error: string }>().error, 'channel_not_found');
  });

  it('desconectar WhatsApp con canal existente encola el job y responde 202', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'WA Con Canal');

    const connect = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/connect',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {},
    });
    assert.equal(connect.statusCode, 202, `connect falló: ${connect.body}`);
    const channelId = connect.json<{ channelId: string }>().channelId;

    const disconnect = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/disconnect',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(disconnect.statusCode, 202, `disconnect falló: ${disconnect.body}`);
    const body = disconnect.json<{ channelId: string; status: string }>();
    assert.equal(body.channelId, channelId);
    assert.equal(body.status, 'disconnected');
  });

  it('no deja desconectar el canal de WhatsApp de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'WA Tenant A');
    const tenantB = await registerTenant(app, 'WA Tenant B');

    const connectB = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/connect',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: {},
    });
    assert.equal(connectB.statusCode, 202);

    const disconnectFromA = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/disconnect',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(disconnectFromA.statusCode, 404);

    const channelB = await prisma.channel.findFirst({
      where: { tenantId: tenantB.tenantId, type: 'whatsapp' },
    });
    assert.equal(channelB?.status, 'disconnected');
  });

  it('desconectar Email sin canal existente devuelve 404', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Email Sin Canal');

    const res = await app.inject({
      method: 'POST',
      url: '/channels/email/disconnect',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json<{ error: string }>().error, 'channel_not_found');
  });

  it('no deja desconectar el canal de Email de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Email Tenant A');
    const tenantB = await registerTenant(app, 'Email Tenant B');

    await prisma.channel.create({
      data: { tenantId: tenantB.tenantId, type: 'email', status: 'disconnected', config: {} },
    });

    const disconnectFromA = await app.inject({
      method: 'POST',
      url: '/channels/email/disconnect',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(disconnectFromA.statusCode, 404);
  });
});
