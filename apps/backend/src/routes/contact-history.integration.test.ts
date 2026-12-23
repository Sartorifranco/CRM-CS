import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { handleIncomingMessage } from '../channels/message-router';
import { customerHistoryForAi } from '../lib/contact-history';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET!, logger: false });
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = `${companyName.replace(/\s+/g, '').toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { companyName, name: 'Admin', email, password: TEST_PASSWORD, acceptedTerms: true },
  });
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { token: res.json<{ token: string }>().token, tenantId: user.tenantId };
}

interface HistoryJson {
  summary: {
    conversations: number;
    purchases: { count: number; total: number };
    openQuotes: { count: number; total: number };
    channels: Array<{ type: string; name: string }>;
  };
  items: Array<{ type: string; firstMessage?: string | null; number?: number; status?: string }>;
}

describe('historial del cliente (integración)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('junta a la misma persona de dos números y muestra consultas, presupuestos y compras', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Casa Historial');
    const auth = { authorization: `Bearer ${admin.token}` };
    const ventas = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'whatsapp', name: 'Ventas', status: 'connected' },
    });
    const administracion = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'whatsapp', name: 'Administración', status: 'connected' },
    });
    const ml = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'mercadolibre', name: 'CASASCHETTINI', status: 'connected' },
    });

    const phone = '5493515551234';
    await handleIncomingMessage({
      tenantId: admin.tenantId,
      channelId: ventas.id,
      externalContactId: phone,
      contactName: 'Marta',
      content: 'Hola, ¿tienen cerámicos 45x45?',
      externalMessageId: 'h-1',
      receivedAt: new Date('2026-12-01T12:00:00Z'),
    });
    await handleIncomingMessage({
      tenantId: admin.tenantId,
      channelId: administracion.id,
      externalContactId: phone,
      contactName: 'Marta',
      content: 'Quería pedir la factura',
      externalMessageId: 'h-2',
      receivedAt: new Date('2026-12-05T12:00:00Z'),
    });
    await handleIncomingMessage({
      tenantId: admin.tenantId,
      channelId: ml.id,
      externalContactId: '777',
      contactName: 'MARTAG',
      content: '¿Hacen envíos?',
      externalMessageId: 'h-3',
      receivedAt: new Date('2026-12-06T12:00:00Z'),
    });

    const ventasContact = await prisma.contact.findFirstOrThrow({ where: { channelId: ventas.id } });
    const adminContact = await prisma.contact.findFirstOrThrow({ where: { channelId: administracion.id } });
    const mlContact = await prisma.contact.findFirstOrThrow({ where: { channelId: ml.id } });
    assert.equal(adminContact.primaryContactId, ventasContact.id, 'mismo teléfono: se agrupa solo');
    assert.equal(mlContact.primaryContactId, null, 'Mercado Libre no trae teléfono: no se adivina');

    const list = await app.inject({ method: 'GET', url: '/contacts?limit=50', headers: auth });
    const listed = list.json<{ items: Array<{ id: string }> }>().items.map((row) => row.id);
    assert.ok(listed.includes(ventasContact.id));
    assert.ok(!listed.includes(adminContact.id), 'el agrupado no aparece suelto');

    const link = await app.inject({
      method: 'POST',
      url: `/contacts/${adminContact.id}/link`,
      headers: auth,
      payload: { contactId: mlContact.id },
    });
    assert.equal(link.statusCode, 200, link.body);
    assert.equal(link.json<{ primaryContactId: string }>().primaryContactId, ventasContact.id);

    // Presupuesto aceptado = compra; otro enviado queda abierto.
    const first = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: auth,
      payload: { contactId: ventasContact.id, items: [{ description: 'Cerámico 45x45', quantity: 20, unitPrice: 1_200_000 }] },
    });
    const firstId = first.json<{ id: string }>().id;
    await app.inject({ method: 'POST', url: `/quotes/${firstId}/sent`, headers: auth, payload: { via: 'chat' } });
    await app.inject({ method: 'POST', url: `/quotes/${firstId}/accept`, headers: auth, payload: {} });
    const second = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: auth,
      payload: { contactId: mlContact.id, items: [{ description: 'Pegamento', quantity: 5, unitPrice: 850_000 }] },
    });
    await app.inject({
      method: 'POST',
      url: `/quotes/${second.json<{ id: string }>().id}/sent`,
      headers: auth,
      payload: { via: 'link' },
    });

    const history = await app.inject({ method: 'GET', url: `/contacts/${mlContact.id}/history`, headers: auth });
    assert.equal(history.statusCode, 200, history.body);
    const data = history.json<HistoryJson>();
    assert.equal(data.summary.conversations, 3);
    assert.deepEqual(data.summary.purchases, { count: 1, total: 24_000_000 });
    assert.deepEqual(data.summary.openQuotes, { count: 1, total: 4_250_000 });
    assert.deepEqual(
      data.summary.channels.map((channel) => channel.name).sort(),
      ['Administración', 'CASASCHETTINI', 'Ventas'],
    );
    assert.ok(data.items.some((item) => item.type === 'conversation' && item.firstMessage === 'Hola, ¿tienen cerámicos 45x45?'));
    assert.ok(data.items.some((item) => item.type === 'won'));
    assert.ok(data.items.some((item) => item.type === 'quote' && item.status === 'sent'));

    const forAi = await customerHistoryForAi(admin.tenantId, adminContact.id);
    assert.match(forAi ?? '', /Presupuesto N\.º 2 .*enviado, sin respuesta/);
    assert.match(forAi ?? '', /Compró: /);

    const detail = await app.inject({ method: 'GET', url: `/contacts/${ventasContact.id}`, headers: auth });
    assert.equal(detail.json<{ linkedContacts: unknown[] }>().linkedContacts.length, 2);

    const unlink = await app.inject({ method: 'POST', url: `/contacts/${mlContact.id}/unlink`, headers: auth, payload: {} });
    assert.equal(unlink.statusCode, 200);
    const afterUnlink = await app.inject({ method: 'GET', url: `/contacts/${ventasContact.id}/history`, headers: auth });
    assert.equal(afterUnlink.json<HistoryJson>().summary.conversations, 2, afterUnlink.body.slice(0, 400));
  });

  it('no deja ver ni agrupar contactos de otra empresa', async () => {
    app = await buildTestApp();
    const a = await registerTenant(app, 'Historial A');
    const b = await registerTenant(app, 'Historial B');
    const contactA = await prisma.contact.create({ data: { tenantId: a.tenantId, name: 'Uno', phone: '3511111111' } });
    const contactB = await prisma.contact.create({ data: { tenantId: b.tenantId, name: 'Dos', phone: '3511111111' } });
    const history = await app.inject({
      method: 'GET',
      url: `/contacts/${contactA.id}/history`,
      headers: { authorization: `Bearer ${b.token}` },
    });
    assert.equal(history.statusCode, 404);
    const link = await app.inject({
      method: 'POST',
      url: `/contacts/${contactB.id}/link`,
      headers: { authorization: `Bearer ${b.token}` },
      payload: { contactId: contactA.id },
    });
    assert.equal(link.statusCode, 404);
    const dupes = await app.inject({
      method: 'GET',
      url: `/contacts/${contactB.id}/duplicates`,
      headers: { authorization: `Bearer ${b.token}` },
    });
    assert.deepEqual(dupes.json(), [], 'el mismo teléfono en otra empresa no cuenta');
  });
});
