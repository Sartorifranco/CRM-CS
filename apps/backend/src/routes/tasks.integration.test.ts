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
  const body = res.json<{ token: string }>();
  return { token: body.token, userId: user.id, name };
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

interface TaskItem {
  id: string;
  title: string;
  status: string;
  dueAt: string;
  conversationId: string | null;
  dealId: string | null;
  assignedUserId: string | null;
  assignedUser: { id: string; name: string } | null;
  conversation: { id: string; contact: { name: string; externalId: string } } | null;
  deal: { id: string; title: string } | null;
}

describe('tareas de seguimiento (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('crea una tarea suelta y otra ligada a una conversación o un negocio', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Tareas Crear');
    const { conversation, contact } = await createConversation(admin.tenantId);
    const deal = await prisma.deal.create({
      data: { tenantId: admin.tenantId, contactId: contact.id, title: 'Propuesta web', value: 5000 },
    });

    const loose = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { title: 'Revisar bandeja', dueAt: '2026-12-01T12:00:00.000Z' },
    });
    assert.equal(loose.statusCode, 201, loose.body);
    const looseTask = loose.json<TaskItem>();
    assert.equal(looseTask.title, 'Revisar bandeja');
    assert.equal(looseTask.status, 'pending');
    assert.equal(looseTask.conversationId, null);
    assert.equal(looseTask.dealId, null);
    assert.equal(looseTask.assignedUserId, null);

    const linked = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        title: 'Llamar al contacto',
        dueAt: '2026-11-21T15:00:00.000Z',
        conversationId: conversation.id,
        dealId: deal.id,
        assignedUserId: admin.userId,
      },
    });
    assert.equal(linked.statusCode, 201, linked.body);
    const linkedTask = linked.json<TaskItem>();
    assert.equal(linkedTask.conversationId, conversation.id);
    assert.equal(linkedTask.conversation?.contact.name, 'Contacto Test');
    assert.equal(linkedTask.dealId, deal.id);
    assert.equal(linkedTask.deal?.title, 'Propuesta web');
    assert.equal(linkedTask.assignedUser?.id, admin.userId);

    const missing = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        title: 'No existe',
        dueAt: '2026-11-21T15:00:00.000Z',
        conversationId: '00000000-0000-4000-8000-000000000000',
      },
    });
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json<{ error: string }>().error, 'conversation_not_found');
  });

  it('filtra por status y assignedToMe, y deja ver las vencidas', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Tareas Filtro');
    const other = await addAgent(app, admin.tenantId, 'Agente Dos');

    const overdue = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        title: 'Vencida',
        dueAt: '2020-01-01T00:00:00.000Z',
        assignedUserId: admin.userId,
      },
    });
    const later = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        title: 'Próxima',
        dueAt: '2026-12-20T00:00:00.000Z',
        assignedUserId: admin.userId,
      },
    });
    const theirs = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        title: 'De otro',
        dueAt: '2026-11-22T00:00:00.000Z',
        assignedUserId: other.userId,
      },
    });
    assert.equal(overdue.statusCode, 201, overdue.body);
    assert.equal(later.statusCode, 201, later.body);
    assert.equal(theirs.statusCode, 201, theirs.body);
    const overdueTask = overdue.json<TaskItem>();
    const laterTask = later.json<TaskItem>();
    const theirTask = theirs.json<TaskItem>();

    const pending = await app.inject({
      method: 'GET',
      url: '/tasks?status=pending',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(pending.statusCode, 200, pending.body);
    const pendingIds = pending.json<TaskItem[]>().map((task) => task.id);
    assert.deepEqual(pendingIds, [overdueTask.id, theirTask.id, laterTask.id]);

    const mine = await app.inject({
      method: 'GET',
      url: '/tasks?assignedToMe=true',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(mine.statusCode, 200, mine.body);
    const mineIds = mine.json<TaskItem[]>().map((task) => task.id);
    assert.deepEqual(mineIds, [overdueTask.id, laterTask.id]);

    const done = await app.inject({
      method: 'PUT',
      url: `/tasks/${laterTask.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { status: 'done' },
    });
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json<TaskItem>().status, 'done');

    const onlyDone = await app.inject({
      method: 'GET',
      url: '/tasks?status=done',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.deepEqual(
      onlyDone.json<TaskItem[]>().map((task) => task.id),
      [laterTask.id],
    );

    const stillPending = await app.inject({
      method: 'GET',
      url: '/tasks?status=pending',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const stillPendingIds = stillPending.json<TaskItem[]>().map((task) => task.id);
    assert.ok(stillPendingIds.includes(overdueTask.id));
    assert.ok(!stillPendingIds.includes(laterTask.id));
  });

  it('filtra por dealId y no cruza tenants', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Tareas Deal A');
    const tenantB = await registerTenant(app, 'Tareas Deal B');
    const { contact: contactA } = await createConversation(tenantA.tenantId);
    const { contact: contactB } = await createConversation(tenantB.tenantId);
    const dealA = await prisma.deal.create({
      data: { tenantId: tenantA.tenantId, contactId: contactA.id, title: 'Deal A', value: 1000 },
    });
    const dealB = await prisma.deal.create({
      data: { tenantId: tenantB.tenantId, contactId: contactB.id, title: 'Deal B', value: 2000 },
    });

    const forDealA = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${tenantA.token}` },
      payload: {
        title: 'Seguimiento A',
        dueAt: '2026-12-01T12:00:00.000Z',
        dealId: dealA.id,
      },
    });
    assert.equal(forDealA.statusCode, 201, forDealA.body);
    const taskA = forDealA.json<TaskItem>();

    const loose = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${tenantA.token}` },
      payload: { title: 'Suelta', dueAt: '2026-12-02T12:00:00.000Z' },
    });
    assert.equal(loose.statusCode, 201, loose.body);

    const forDealB = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: {
        title: 'Seguimiento B',
        dueAt: '2026-12-01T12:00:00.000Z',
        dealId: dealB.id,
      },
    });
    assert.equal(forDealB.statusCode, 201, forDealB.body);

    const filtered = await app.inject({
      method: 'GET',
      url: `/tasks?dealId=${dealA.id}`,
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(filtered.statusCode, 200, filtered.body);
    const filteredIds = filtered.json<TaskItem[]>().map((task) => task.id);
    assert.deepEqual(filteredIds, [taskA.id]);

    const crossTenant = await app.inject({
      method: 'GET',
      url: `/tasks?dealId=${dealB.id}`,
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(crossTenant.statusCode, 200, crossTenant.body);
    assert.deepEqual(crossTenant.json<TaskItem[]>(), []);
  });

  it('no deja ver ni modificar una tarea de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Tareas Tenant A');
    const tenantB = await registerTenant(app, 'Tareas Tenant B');
    const { conversation } = await createConversation(tenantB.tenantId);

    const created = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: {
        title: 'Seguimiento ajeno',
        dueAt: '2026-12-01T12:00:00.000Z',
        conversationId: conversation.id,
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const foreignTask = created.json<TaskItem>();

    const list = await app.inject({
      method: 'GET',
      url: '/tasks',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(list.json<TaskItem[]>(), []);

    const update = await app.inject({
      method: 'PUT',
      url: `/tasks/${foreignTask.id}`,
      headers: { authorization: `Bearer ${tenantA.token}` },
      payload: { status: 'done' },
    });
    assert.equal(update.statusCode, 404, update.body);
    assert.equal(update.json<{ error: string }>().error, 'task_not_found');

    const remove = await app.inject({
      method: 'DELETE',
      url: `/tasks/${foreignTask.id}`,
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(remove.statusCode, 404, remove.body);

    const attachForeign = await app.inject({
      method: 'POST',
      url: '/tasks',
      headers: { authorization: `Bearer ${tenantA.token}` },
      payload: {
        title: 'Enganchar ajena',
        dueAt: '2026-12-01T12:00:00.000Z',
        conversationId: conversation.id,
      },
    });
    assert.equal(attachForeign.statusCode, 404, attachForeign.body);

    const unchanged = await prisma.followUpTask.findUniqueOrThrow({ where: { id: foreignTask.id } });
    assert.equal(unchanged.status, 'pending');
    assert.equal(unchanged.tenantId, tenantB.tenantId);
  });
});
