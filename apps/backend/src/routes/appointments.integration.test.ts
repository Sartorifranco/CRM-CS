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

async function createConversation(tenantId: string) {
  const channel = await prisma.channel.create({
    data: { tenantId, type: 'whatsapp', status: 'connected', config: {} },
  });
  const contact = await prisma.contact.create({
    data: { tenantId, channelId: channel.id, externalId: unique('549351'), name: 'Contacto Test' },
  });
  const conversation = await prisma.conversation.create({
    data: { tenantId, channelId: channel.id, contactId: contact.id, status: 'human' },
  });
  return { conversation, contact };
}

interface AppointmentItem {
  id: string;
  title: string;
  status: string;
  scheduledAt: string;
  contactId: string;
  conversationId: string | null;
  contact: { id: string; name: string; externalId: string };
}

describe('turnos (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('crea, lista con filtros, edita y borra un turno', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Turnos CRUD');
    const { conversation, contact } = await createConversation(admin.tenantId);
    const auth = { authorization: `Bearer ${admin.token}` };

    const first = await app.inject({
      method: 'POST',
      url: '/appointments',
      headers: auth,
      payload: {
        contactId: contact.id,
        conversationId: conversation.id,
        title: 'Corte de pelo',
        scheduledAt: '2026-12-10T15:00:00.000Z',
      },
    });
    assert.equal(first.statusCode, 201, first.body);
    const firstItem = first.json<AppointmentItem>();
    assert.equal(firstItem.status, 'scheduled');
    assert.equal(firstItem.conversationId, conversation.id);
    assert.equal(firstItem.contact.name, 'Contacto Test');

    const second = await app.inject({
      method: 'POST',
      url: '/appointments',
      headers: auth,
      payload: { contactId: contact.id, title: 'Control', scheduledAt: '2026-12-05T10:00:00.000Z' },
    });
    assert.equal(second.statusCode, 201, second.body);
    const secondItem = second.json<AppointmentItem>();
    assert.equal(secondItem.conversationId, null);

    const all = await app.inject({ method: 'GET', url: '/appointments', headers: auth });
    assert.equal(all.statusCode, 200, all.body);
    assert.deepEqual(
      all.json<AppointmentItem[]>().map((item) => item.id),
      [secondItem.id, firstItem.id],
    );

    const range = await app.inject({
      method: 'GET',
      url: '/appointments?from=2026-12-08T00:00:00.000Z&to=2026-12-31T00:00:00.000Z',
      headers: auth,
    });
    assert.deepEqual(
      range.json<AppointmentItem[]>().map((item) => item.id),
      [firstItem.id],
    );

    const badRange = await app.inject({
      method: 'GET',
      url: '/appointments?from=no-es-fecha',
      headers: auth,
    });
    assert.equal(badRange.statusCode, 400, badRange.body);

    const updated = await app.inject({
      method: 'PUT',
      url: `/appointments/${secondItem.id}`,
      headers: auth,
      payload: { status: 'completed', title: 'Control anual', scheduledAt: '2026-12-06T10:00:00.000Z' },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    const updatedItem = updated.json<AppointmentItem>();
    assert.equal(updatedItem.status, 'completed');
    assert.equal(updatedItem.title, 'Control anual');
    assert.equal(updatedItem.scheduledAt, '2026-12-06T10:00:00.000Z');

    const completed = await app.inject({
      method: 'GET',
      url: '/appointments?status=completed',
      headers: auth,
    });
    assert.deepEqual(
      completed.json<AppointmentItem[]>().map((item) => item.id),
      [secondItem.id],
    );
    const scheduled = await app.inject({
      method: 'GET',
      url: '/appointments?status=scheduled',
      headers: auth,
    });
    assert.deepEqual(
      scheduled.json<AppointmentItem[]>().map((item) => item.id),
      [firstItem.id],
    );

    const removed = await app.inject({
      method: 'DELETE',
      url: `/appointments/${firstItem.id}`,
      headers: auth,
    });
    assert.equal(removed.statusCode, 200, removed.body);
    const remaining = await app.inject({ method: 'GET', url: '/appointments', headers: auth });
    assert.deepEqual(
      remaining.json<AppointmentItem[]>().map((item) => item.id),
      [secondItem.id],
    );
  });

  it('valida el body al crear', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Turnos Validacion');
    const { contact } = await createConversation(admin.tenantId);
    const auth = { authorization: `Bearer ${admin.token}` };

    const badDate = await app.inject({
      method: 'POST',
      url: '/appointments',
      headers: auth,
      payload: { contactId: contact.id, title: 'X', scheduledAt: 'mañana' },
    });
    assert.equal(badDate.statusCode, 400, badDate.body);

    const missingContact = await app.inject({
      method: 'POST',
      url: '/appointments',
      headers: auth,
      payload: {
        contactId: '00000000-0000-4000-8000-000000000000',
        title: 'X',
        scheduledAt: '2026-12-10T15:00:00.000Z',
      },
    });
    assert.equal(missingContact.statusCode, 404, missingContact.body);
    assert.equal(missingContact.json<{ error: string }>().error, 'contact_not_found');
  });

  it('no deja ver, modificar ni crear turnos con datos de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Turnos Tenant A');
    const tenantB = await registerTenant(app, 'Turnos Tenant B');
    const { conversation, contact } = await createConversation(tenantB.tenantId);

    const created = await app.inject({
      method: 'POST',
      url: '/appointments',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: {
        contactId: contact.id,
        conversationId: conversation.id,
        title: 'Turno ajeno',
        scheduledAt: '2026-12-10T15:00:00.000Z',
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const foreign = created.json<AppointmentItem>();
    const headersA = { authorization: `Bearer ${tenantA.token}` };

    const list = await app.inject({ method: 'GET', url: '/appointments', headers: headersA });
    assert.deepEqual(list.json<AppointmentItem[]>(), []);

    const update = await app.inject({
      method: 'PUT',
      url: `/appointments/${foreign.id}`,
      headers: headersA,
      payload: { status: 'cancelled' },
    });
    assert.equal(update.statusCode, 404, update.body);
    assert.equal(update.json<{ error: string }>().error, 'appointment_not_found');

    const remove = await app.inject({
      method: 'DELETE',
      url: `/appointments/${foreign.id}`,
      headers: headersA,
    });
    assert.equal(remove.statusCode, 404, remove.body);

    const attachForeignContact = await app.inject({
      method: 'POST',
      url: '/appointments',
      headers: headersA,
      payload: { contactId: contact.id, title: 'Robo', scheduledAt: '2026-12-10T15:00:00.000Z' },
    });
    assert.equal(attachForeignContact.statusCode, 404, attachForeignContact.body);

    const own = await createConversation(tenantA.tenantId);
    const attachForeignConversation = await app.inject({
      method: 'POST',
      url: '/appointments',
      headers: headersA,
      payload: {
        contactId: own.contact.id,
        conversationId: conversation.id,
        title: 'Robo',
        scheduledAt: '2026-12-10T15:00:00.000Z',
      },
    });
    assert.equal(attachForeignConversation.statusCode, 404, attachForeignConversation.body);
    assert.equal(
      attachForeignConversation.json<{ error: string }>().error,
      'conversation_not_found',
    );

    const unchanged = await prisma.appointment.findUniqueOrThrow({ where: { id: foreign.id } });
    assert.equal(unchanged.status, 'scheduled');
    assert.equal(unchanged.tenantId, tenantB.tenantId);
  });
});
