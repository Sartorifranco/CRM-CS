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

describe('varios números de WhatsApp por empresa (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    delete process.env.WHATSAPP_MAX_PER_TENANT;
  });

  it('agrega números con nombre, los lista, renombra y desconecta uno solo', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Casa Varios Numeros');
    const auth = { authorization: `Bearer ${admin.token}` };

    const ventas = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/connect',
      headers: auth,
      payload: { addNew: true, name: 'Ventas' },
    });
    assert.equal(ventas.statusCode, 202, ventas.body);
    const admin2 = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/connect',
      headers: auth,
      payload: { addNew: true, name: 'Administración' },
    });
    assert.equal(admin2.statusCode, 202, admin2.body);
    const ventasId = ventas.json<{ channelId: string }>().channelId;
    const adminId = admin2.json<{ channelId: string }>().channelId;
    assert.notEqual(ventasId, adminId);

    // Reconectar sin addNew no crea otro.
    const again = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/connect',
      headers: auth,
      payload: { channelId: adminId },
    });
    assert.equal(again.json<{ channelId: string }>().channelId, adminId);

    const renamed = await app.inject({
      method: 'PATCH',
      url: `/channels/${adminId}`,
      headers: auth,
      payload: { name: 'Cobranzas' },
    });
    assert.equal(renamed.statusCode, 200, renamed.body);

    const list = await app.inject({ method: 'GET', url: '/channels', headers: auth });
    const names = list
      .json<Array<{ type: string; name: string }>>()
      .filter((channel) => channel.type === 'whatsapp')
      .map((channel) => channel.name)
      .sort();
    assert.deepEqual(names, ['Cobranzas', 'Ventas']);

    await prisma.channel.updateMany({ where: { tenantId: admin.tenantId }, data: { status: 'connected' } });
    const disconnect = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/disconnect',
      headers: auth,
      payload: { channelId: adminId },
    });
    assert.equal(disconnect.statusCode, 202, disconnect.body);
    assert.equal(disconnect.json<{ channelId: string }>().channelId, adminId);
  });

  it('respeta el tope de números y no deja renombrar canales de otra empresa', async () => {
    process.env.WHATSAPP_MAX_PER_TENANT = '1';
    app = await buildTestApp();
    const a = await registerTenant(app, 'Tope A');
    const b = await registerTenant(app, 'Tope B');

    const first = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/connect',
      headers: { authorization: `Bearer ${a.token}` },
      payload: { addNew: true },
    });
    assert.equal(first.statusCode, 202);
    const second = await app.inject({
      method: 'POST',
      url: '/channels/whatsapp/connect',
      headers: { authorization: `Bearer ${a.token}` },
      payload: { addNew: true },
    });
    assert.equal(second.statusCode, 409);
    assert.equal(second.json<{ error: string }>().error, 'channel_limit');

    const foreign = await app.inject({
      method: 'PATCH',
      url: `/channels/${first.json<{ channelId: string }>().channelId}`,
      headers: { authorization: `Bearer ${b.token}` },
      payload: { name: 'Robado' },
    });
    assert.equal(foreign.statusCode, 404);
  });
});
