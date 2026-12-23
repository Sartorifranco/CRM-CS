import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { handleIncomingMessage } from '../channels/message-router';
import { prisma } from '../db/prisma';
import { getAiReplyQueue } from '../queues/ai-reply';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

after(async () => {
  await getAiReplyQueue().close();
});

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

interface ContactListItem {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  externalId: string | null;
  channelType: string | null;
  tags: Array<{ id: string; name: string; color: string }>;
  lastMessageAt: string | null;
  createdAt: string;
}

describe('contactos (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('crea un contacto, rechaza duplicado y lista en formato plano y paginado', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Contactos Alta');

    const created = await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Ada Lovelace', phone: '+54 9 11 5555-1234', email: 'Ada@Example.com' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const contact = created.json<ContactListItem>();
    assert.equal(contact.name, 'Ada Lovelace');
    assert.equal(contact.phone, '5491155551234');
    assert.equal(contact.email, 'ada@example.com');
    assert.equal(contact.channelType, null);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Otra', email: 'ada@example.com' },
    });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    assert.equal(duplicate.json<{ error: string; contactId: string }>().error, 'contact_exists');
    assert.equal(duplicate.json<{ contactId: string }>().contactId, contact.id);

    const flat = await app.inject({
      method: 'GET',
      url: '/contacts',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(flat.statusCode, 200, flat.body);
    const flatBody = flat.json<ContactListItem[]>();
    assert.ok(Array.isArray(flatBody));
    assert.ok(flatBody.some((row) => row.id === contact.id));

    const paged = await app.inject({
      method: 'GET',
      url: '/contacts?q=ada',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(paged.statusCode, 200, paged.body);
    const page = paged.json<{ items: ContactListItem[]; nextCursor: string | null }>();
    assert.ok(Array.isArray(page.items));
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.id, contact.id);
  });

  it('filtra por etiqueta y aislá entre tenants', async () => {
    app = await buildTestApp();
    const alpha = await registerTenant(app, 'Contactos Tag A');
    const beta = await registerTenant(app, 'Contactos Tag B');

    const tag = await app.inject({
      method: 'POST',
      url: '/tags',
      headers: { authorization: `Bearer ${alpha.token}` },
      payload: { name: 'VIP', color: '#ef4444' },
    });
    assert.equal(tag.statusCode, 201, tag.body);
    const tagId = tag.json<{ id: string }>().id;

    const vip = await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${alpha.token}` },
      payload: { name: 'VIP Uno', email: 'vip@example.com', tagIds: [tagId] },
    });
    assert.equal(vip.statusCode, 201, vip.body);
    await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${alpha.token}` },
      payload: { name: 'Normal', email: 'normal@example.com' },
    });

    const filtered = await app.inject({
      method: 'GET',
      url: `/contacts?tagId=${tagId}`,
      headers: { authorization: `Bearer ${alpha.token}` },
    });
    assert.equal(filtered.statusCode, 200, filtered.body);
    const items = filtered.json<{ items: ContactListItem[] }>().items;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.name, 'VIP Uno');

    const foreign = await app.inject({
      method: 'GET',
      url: `/contacts/${vip.json<{ id: string }>().id}`,
      headers: { authorization: `Bearer ${beta.token}` },
    });
    assert.equal(foreign.statusCode, 404, foreign.body);
  });

  it('devuelve la ficha con conversaciones y negocios', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Contactos Ficha');

    const created = await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Ficha', email: 'ficha@example.com', notes: 'Cliente frecuente' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const contactId = created.json<{ id: string }>().id;

    const channel = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    await prisma.contact.update({
      where: { id: contactId },
      data: { channelId: channel.id, externalId: 'ficha@example.com' },
    });
    const conversation = await prisma.conversation.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        contactId,
        status: 'human',
        lastMessageAt: new Date(),
      },
    });
    await prisma.deal.create({
      data: {
        tenantId: admin.tenantId,
        contactId,
        title: 'Propuesta',
        value: 10000,
        stage: 'new',
      },
    });

    const detail = await app.inject({
      method: 'GET',
      url: `/contacts/${contactId}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(detail.statusCode, 200, detail.body);
    const body = detail.json<{
      notes: string | null;
      conversations: Array<{ id: string; channelType: string }>;
      deals: Array<{ title: string; value: number }>;
      orders: unknown[];
      tasks: unknown[];
    }>();
    assert.equal(body.notes, 'Cliente frecuente');
    assert.equal(body.conversations.length, 1);
    assert.equal(body.conversations[0]?.id, conversation.id);
    assert.equal(body.conversations[0]?.channelType, 'email');
    assert.equal(body.deals.length, 1);
    assert.equal(body.deals[0]?.title, 'Propuesta');
    assert.deepEqual(body.orders, []);
    assert.ok(Array.isArray(body.tasks));
  });

  it('importa filas, crea etiquetas y reporta errores', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Contactos Import');

    const previa = await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Previa', email: 'previa@example.com' },
    });
    assert.equal(previa.statusCode, 201, previa.body);

    const imported = await app.inject({
      method: 'POST',
      url: '/contacts/import',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        rows: [
          { name: 'Nueva', email: 'nueva@example.com', tags: ['Hot'] },
          { name: 'Actualizar', email: 'previa@example.com', tags: ['Hot'] },
          { name: '', email: 'sin-nombre@example.com' },
          { name: 'Sin datos' },
          { name: 'Mail malo', email: 'no-es-mail' },
        ],
      },
    });
    assert.equal(imported.statusCode, 200, imported.body);
    const result = imported.json<{
      created: number;
      updated: number;
      errors: Array<{ row: number; error: string }>;
    }>();
    assert.equal(result.created, 1);
    assert.equal(result.updated, 1);
    assert.equal(result.errors.length, 3);
    assert.deepEqual(
      result.errors.map((row) => row.error).sort(),
      ['invalid_email', 'name_required', 'phone_or_email_required'],
    );

    const tags = await prisma.tag.findMany({
      where: { tenantId: admin.tenantId, name: 'Hot' },
    });
    assert.equal(tags.length, 1);

    const updated = await prisma.contact.findFirstOrThrow({
      where: { tenantId: admin.tenantId, email: 'previa@example.com' },
      include: { tags: true },
    });
    assert.equal(updated.name, 'Previa');
    assert.ok(updated.tags.some((tag) => tag.name === 'Hot'));
  });

  it('no borra un contacto con historial', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Contactos Delete');

    const created = await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Con Historial', email: 'hist@example.com' },
    });
    const contactId = created.json<{ id: string }>().id;
    const channel = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    await prisma.contact.update({
      where: { id: contactId },
      data: { channelId: channel.id, externalId: 'hist@example.com' },
    });
    await prisma.conversation.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        contactId,
        status: 'closed',
      },
    });

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/contacts/${contactId}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(deleted.statusCode, 409, deleted.body);
    assert.equal(deleted.json<{ error: string }>().error, 'contact_has_history');

    const clean = await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Sin Historial', phone: '5491111222333' },
    });
    const cleanId = clean.json<{ id: string }>().id;
    const ok = await app.inject({
      method: 'DELETE',
      url: `/contacts/${cleanId}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(ok.statusCode, 200, ok.body);
  });

  it('vincula un contacto manual al mensaje entrante de WhatsApp del mismo teléfono', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Contactos Link');

    const phone = `54911${String(Date.now()).slice(-8)}`;
    const created = await app.inject({
      method: 'POST',
      url: '/contacts',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Manual WhatsApp', phone },
    });
    assert.equal(created.statusCode, 201, created.body);
    const manualId = created.json<{ id: string }>().id;

    const channel = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'whatsapp', status: 'connected', config: {} },
    });

    await handleIncomingMessage({
      tenantId: admin.tenantId,
      channelId: channel.id,
      externalContactId: phone,
      content: 'Hola desde WhatsApp',
      externalMessageId: unique('wa-msg'),
      receivedAt: new Date(),
    });

    const contacts = await prisma.contact.findMany({
      where: { tenantId: admin.tenantId, phone },
    });
    assert.equal(contacts.length, 1);
    assert.equal(contacts[0]?.id, manualId);
    assert.equal(contacts[0]?.channelId, channel.id);
    assert.equal(contacts[0]?.externalId, phone);
    assert.equal(contacts[0]?.name, 'Manual WhatsApp');

    const conversations = await prisma.conversation.findMany({
      where: { tenantId: admin.tenantId, contactId: manualId },
    });
    assert.equal(conversations.length, 1);
  });
});
