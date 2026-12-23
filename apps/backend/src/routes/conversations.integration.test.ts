import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Job } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import { AIEngineService } from '../ai/AIEngineService';
import { prisma } from '../db/prisma';
import type { AiReplyJobData } from '../queues/ai-reply';
import {
  closeOutboundQueues,
  setOutboundQueue,
  type OutboundMessageJobData,
  type OutboundQueueLike,
} from '../queues/outbound-message';
import { processAiReplyJob } from '../workers/ai-reply.worker';
import { TEST_PASSWORD } from '../test-support/passwords';

function fakeOutboundQueue(): {
  jobs: Array<{ name: string; data: OutboundMessageJobData; opts?: { jobId?: string } }>;
  queue: OutboundQueueLike;
} {
  const jobs: Array<{ name: string; data: OutboundMessageJobData; opts?: { jobId?: string } }> = [];
  return {
    jobs,
    queue: {
      add: async (name, data, opts) => {
        jobs.push({ name, data, opts });
      },
      close: async () => undefined,
      getJob: async () => null,
    },
  };
}

/** Evita que un POST /messages cree una cola BullMQ real y deje el proceso colgado. */
function installSilentOutboundQueues(): void {
  setOutboundQueue('whatsapp', fakeOutboundQueue().queue);
  setOutboundQueue('email', fakeOutboundQueue().queue);
}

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
  return { token: body.token, userId: user.id };
}

async function createConversation(tenantId: string, status: 'bot' | 'needs_human' | 'human' | 'closed') {
  const channel = await prisma.channel.create({
    data: { tenantId, type: 'whatsapp', status: 'connected', config: {} },
  });
  const contact = await prisma.contact.create({
    data: { tenantId, channelId: channel.id, externalId: unique('549351'), name: 'Contacto Test' },
  });
  return prisma.conversation.create({
    data: { tenantId, channelId: channel.id, contactId: contact.id, status },
  });
}

describe('conversaciones: cerrar y liberar (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await closeOutboundQueues();
    await app?.close();
    app = undefined;
  });

  it('cierra una conversación y deja de aparecer en el filtro por defecto de needs_human', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Cierre Test');
    const conversation = await createConversation(admin.tenantId, 'human');

    const close = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/close`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(close.statusCode, 200);
    assert.equal(close.json<{ status: string }>().status, 'closed');

    const filteredClosed = await app.inject({
      method: 'GET',
      url: '/conversations?status=closed',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const closedList = filteredClosed.json<Array<{ id: string }>>();
    assert.ok(closedList.some((c) => c.id === conversation.id));

    const filteredHuman = await app.inject({
      method: 'GET',
      url: '/conversations?status=human',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const humanList = filteredHuman.json<Array<{ id: string }>>();
    assert.ok(!humanList.some((c) => c.id === conversation.id));
  });

  it('release vuelve a poner una conversación cerrada en estado bot', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Release Test');
    const conversation = await createConversation(admin.tenantId, 'closed');

    const release = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/release`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(release.statusCode, 200);
    assert.equal(release.json<{ status: string }>().status, 'bot');
  });

  it('no deja cerrar ni liberar una conversación de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Tenant Close A');
    const tenantB = await registerTenant(app, 'Tenant Close B');
    const conversationB = await createConversation(tenantB.tenantId, 'human');

    const close = await app.inject({
      method: 'POST',
      url: `/conversations/${conversationB.id}/close`,
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(close.statusCode, 404);
  });

  it('el primer agente en responder se queda con la conversación, y no se la pisa otro', async () => {
    app = await buildTestApp();
    installSilentOutboundQueues();
    const admin = await registerTenant(app, 'Asignación Test');
    const otherAgent = await addAgent(app, admin.tenantId, 'Otro Agente');
    const conversation = await createConversation(admin.tenantId, 'needs_human');

    await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/messages`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { content: 'Hola, te ayudo yo' },
    });
    const afterFirstReply = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
    });
    assert.equal(afterFirstReply.assignedUserId, admin.userId);

    await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/messages`,
      headers: { authorization: `Bearer ${otherAgent.token}` },
      payload: { content: 'Me meto yo también' },
    });
    const afterSecondReply = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
    });
    assert.equal(afterSecondReply.assignedUserId, admin.userId);
  });

  it('release libera la conversación: queda sin dueño', async () => {
    app = await buildTestApp();
    installSilentOutboundQueues();
    const admin = await registerTenant(app, 'Liberar Asignación Test');
    const conversation = await createConversation(admin.tenantId, 'needs_human');

    await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/messages`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { content: 'Hola' },
    });
    const assigned = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(assigned.assignedUserId, admin.userId);

    await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/release`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const released = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(released.assignedUserId, null);
  });

  it('?assignedToMe=true solo devuelve las conversaciones asignadas al usuario que pregunta', async () => {
    app = await buildTestApp();
    installSilentOutboundQueues();
    const admin = await registerTenant(app, 'Filtro Asignado Test');
    const otherAgent = await addAgent(app, admin.tenantId, 'Agente Dos');
    const mine = await createConversation(admin.tenantId, 'needs_human');
    const theirs = await createConversation(admin.tenantId, 'needs_human');

    await app.inject({
      method: 'POST',
      url: `/conversations/${mine.id}/messages`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { content: 'La tomo yo' },
    });
    await app.inject({
      method: 'POST',
      url: `/conversations/${theirs.id}/messages`,
      headers: { authorization: `Bearer ${otherAgent.token}` },
      payload: { content: 'La tomo yo' },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/conversations?assignedToMe=true',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(res.statusCode, 200);
    const list = res.json<Array<{ id: string }>>();
    assert.ok(list.some((c) => c.id === mine.id));
    assert.ok(!list.some((c) => c.id === theirs.id));
  });
});

function replyJob(conversationId: string, messageId: string): Job<AiReplyJobData> {
  return {
    data: { conversationId, messageId },
    updateData: async () => undefined,
    moveToDelayed: async () => undefined,
  } as unknown as Job<AiReplyJobData>;
}

describe('respuestas de IA pendientes de aprobación', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await closeOutboundQueues();
    await app?.close();
    app = undefined;
  });

  it('deja la respuesta pendiente, la descarta sin cambiar el estado y no la expone a otro tenant', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Aprobacion IA');
    const other = await registerTenant(app, 'Aprobacion Ajena');
    const profile = await prisma.agentProfile.findFirstOrThrow({ where: { tenantId: admin.tenantId } });
    await prisma.agentProfile.update({
      where: { id: profile.id },
      data: { autonomyLevel: 'requires_approval', systemPrompt: 'Respondé breve.' },
    });

    const channel = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        externalId: `${unique('cliente')}@example.com`,
        name: 'Ada',
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'bot',
        agentProfileId: profile.id,
      },
    });
    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        tenantId: admin.tenantId,
        direction: 'in',
        sender: 'contact',
        content: 'Hola, necesito ayuda',
      },
    });

    await processAiReplyJob(replyJob(conversation.id, message.id), undefined, 'all', {
      generateReply: (conversationId) =>
        AIEngineService.generateReply(conversationId, {
          complete: async () => 'Te ayudo con eso',
        }),
    });

    const stored = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      include: { pendingAiReply: true },
    });
    assert.equal(stored.status, 'needs_human');
    assert.equal(stored.pendingAiReply?.content, 'Te ayudo con eso');
    assert.equal(stored.pendingAiReply?.agentProfileId, profile.id);

    const detail = await app.inject({
      method: 'GET',
      url: `/conversations/${conversation.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(detail.statusCode, 200, detail.body);
    const body = detail.json<{
      status: string;
      pendingAiReply: { content: string } | null;
      escalationReason: string | null;
      escalatedAt: string | null;
    }>();
    assert.equal(body.status, 'needs_human');
    assert.equal(body.pendingAiReply?.content, 'Te ayudo con eso');
    assert.equal(body.escalationReason, 'requiere_aprobacion');
    assert.ok(body.escalatedAt);
    assert.equal(stored.escalationReason, 'requiere_aprobacion');
    assert.ok(stored.escalatedAt);

    const escalationAudit = await prisma.auditLog.findFirst({
      where: { tenantId: admin.tenantId, entityId: conversation.id, action: 'conversation.escalated' },
    });
    assert.ok(escalationAudit);
    assert.equal(escalationAudit.actorUserId, null);
    assert.equal(
      (escalationAudit.metadata as { reason?: string }).reason,
      'requiere_aprobacion',
    );

    const foreign = await app.inject({
      method: 'DELETE',
      url: `/conversations/${conversation.id}/pending-reply`,
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert.equal(foreign.statusCode, 404);
    assert.ok(await prisma.pendingAiReply.findUnique({ where: { conversationId: conversation.id } }));

    const discarded = await app.inject({
      method: 'DELETE',
      url: `/conversations/${conversation.id}/pending-reply`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(discarded.statusCode, 200, discarded.body);
    assert.equal(await prisma.pendingAiReply.findUnique({ where: { conversationId: conversation.id } }), null);

    const afterDiscard = await app.inject({
      method: 'GET',
      url: `/conversations/${conversation.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const afterBody = afterDiscard.json<{ status: string; pendingAiReply: unknown }>();
    assert.equal(afterBody.status, 'needs_human');
    assert.equal(afterBody.pendingAiReply, null);

    const missing = await app.inject({
      method: 'DELETE',
      url: `/conversations/${conversation.id}/pending-reply`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json<{ error: string }>().error, 'pending_reply_not_found');
  });

  it('un mensaje humano enviado borra la respuesta pendiente', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Mensaje Borra Pendiente');
    const conversation = await createConversation(admin.tenantId, 'needs_human');
    await prisma.pendingAiReply.create({
      data: {
        tenantId: admin.tenantId,
        conversationId: conversation.id,
        content: 'Texto sugerido',
      },
    });

    const fake = fakeOutboundQueue();
    setOutboundQueue('whatsapp', fake.queue);
    try {
      const sent = await app.inject({
        method: 'POST',
        url: `/conversations/${conversation.id}/messages`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { content: 'Te respondo yo' },
      });
      assert.equal(sent.statusCode, 201, sent.body);
      const body = sent.json<{ id: string; deliveryStatus: string | null }>();
      assert.equal(body.deliveryStatus, 'pending');
      assert.equal(fake.jobs.length, 1);
      assert.equal(fake.jobs[0]?.data.messageId, body.id);
      assert.equal(fake.jobs[0]?.opts?.jobId, body.id);
    } finally {
      setOutboundQueue('whatsapp', null);
    }

    assert.equal(await prisma.pendingAiReply.findUnique({ where: { conversationId: conversation.id } }), null);
    const stored = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(stored.status, 'human');
  });

  it('guarda el motivo al escalar y lo limpia al liberar', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Escala Motivo');
    const channel = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        externalId: `${unique('cliente')}@example.com`,
        name: 'Nico',
      },
    });
    const conversation = await prisma.conversation.create({
      data: { tenantId: admin.tenantId, channelId: channel.id, contactId: contact.id, status: 'bot' },
    });
    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        tenantId: admin.tenantId,
        direction: 'in',
        sender: 'contact',
        content: 'quiero un humano',
      },
    });

    await processAiReplyJob(replyJob(conversation.id, message.id), undefined, 'all', {
      generateReply: async () => ({ escalate: true, reason: 'palabra_clave:humano' }),
    });

    const stored = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(stored.status, 'needs_human');
    assert.equal(stored.escalationReason, 'palabra_clave:humano');
    assert.ok(stored.escalatedAt);

    const listed = await app.inject({
      method: 'GET',
      url: '/conversations?status=needs_human',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const row = listed.json<Array<{ id: string; escalationReason: string | null }>>().find(
      (item) => item.id === conversation.id,
    );
    assert.equal(row?.escalationReason, 'palabra_clave:humano');

    const audit = await prisma.auditLog.findFirst({
      where: { tenantId: admin.tenantId, entityId: conversation.id, action: 'conversation.escalated' },
    });
    assert.ok(audit);
    assert.equal(audit.actorUserId, null);
    assert.equal((audit.metadata as { reason?: string }).reason, 'palabra_clave:humano');

    const release = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/release`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(release.statusCode, 200, release.body);
    const releasedBody = release.json<{ status: string; escalationReason: string | null; escalatedAt: string | null }>();
    assert.equal(releasedBody.status, 'bot');
    assert.equal(releasedBody.escalationReason, null);
    assert.ok(releasedBody.escalatedAt, 'la derivación queda registrada para las métricas');

    const cleared = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(cleared.escalationReason, null);
    assert.ok(cleared.escalatedAt);
    assert.equal(cleared.assignedUserId, null);
  });
});

describe('conversaciones salientes (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await closeOutboundQueues();
    await app?.close();
    app = undefined;
  });

  it('crea una conversación saliente por email y encola el envío', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Saliente Email');
    await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });

    const fake = fakeOutboundQueue();
    setOutboundQueue('email', fake.queue);
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/conversations',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: {
          channel: 'email',
          to: 'Cliente@Example.com',
          name: 'Cliente Demo',
          subject: 'Seguimiento',
          content: 'Hola, te escribo desde Kora',
        },
      });
      assert.equal(created.statusCode, 201, created.body);
      const body = created.json<{
        id: string;
        status: string;
        channelType: string;
        assignedUserId: string | null;
        contact: { name: string; externalId: string };
      }>();
      assert.equal(body.status, 'human');
      assert.equal(body.channelType, 'email');
      assert.equal(body.assignedUserId, admin.userId);
      assert.equal(body.contact.externalId, 'cliente@example.com');
      assert.equal(body.contact.name, 'Cliente Demo');

      const messages = await prisma.message.findMany({
        where: { conversationId: body.id, tenantId: admin.tenantId },
      });
      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.direction, 'out');
      assert.equal(messages[0]?.sender, 'human');
      assert.equal(messages[0]?.deliveryStatus, 'pending');
      assert.equal(messages[0]?.deliverySubject, 'Seguimiento');
      assert.equal(fake.jobs.length, 1);
      assert.equal(fake.jobs[0]?.data.messageId, messages[0]?.id);
      assert.equal(fake.jobs[0]?.opts?.jobId, messages[0]?.id);
      assert.ok(!String(fake.jobs[0]?.opts?.jobId ?? '').includes(':'));

      const audit = await prisma.auditLog.findFirst({
        where: {
          tenantId: admin.tenantId,
          entityId: body.id,
          action: 'conversation.outbound_created',
        },
      });
      assert.ok(audit);
    } finally {
      setOutboundQueue('email', null);
    }
  });

  it('responde 409 si el canal no está conectado', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Saliente Desconectado');
    await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'disconnected', config: {} },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/conversations',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        channel: 'email',
        to: 'alguien@example.com',
        content: 'Hola',
      },
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json<{ error: string }>().error, 'channel_not_connected');
  });

  it('responde 400 con un número de WhatsApp inválido', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Saliente Numero');
    await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'whatsapp', status: 'connected', config: {} },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/conversations',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        channel: 'whatsapp',
        to: '123',
        content: 'Hola',
      },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json<{ error: string }>().error, 'invalid_recipient');
  });

  it('no deja crear una saliente usando el canal de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Saliente Tenant A');
    const tenantB = await registerTenant(app, 'Saliente Tenant B');
    await prisma.channel.create({
      data: { tenantId: tenantB.tenantId, type: 'email', status: 'connected', config: {} },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/conversations',
      headers: { authorization: `Bearer ${tenantA.token}` },
      payload: {
        channel: 'email',
        to: 'cruzado@example.com',
        content: 'No debería pasar',
      },
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(
      await prisma.conversation.count({ where: { tenantId: tenantA.tenantId } }),
      0,
    );
    assert.equal(
      await prisma.conversation.count({ where: { tenantId: tenantB.tenantId } }),
      0,
    );
  });

  it('reusa la conversación abierta existente con el mismo contacto', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Saliente Reusa');
    const channel = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        externalId: 'reusa@example.com',
        name: 'Reusa',
      },
    });
    const existing = await prisma.conversation.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'bot',
      },
    });

    const fake = fakeOutboundQueue();
    setOutboundQueue('email', fake.queue);
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/conversations',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: {
          channel: 'email',
          to: 'reusa@example.com',
          content: 'Segundo mensaje',
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json<{ id: string; status: string; assignedUserId: string | null }>();
      assert.equal(body.id, existing.id);
      assert.equal(body.status, 'human');
      assert.equal(body.assignedUserId, admin.userId);
      assert.equal(
        await prisma.conversation.count({
          where: { tenantId: admin.tenantId, contactId: contact.id },
        }),
        1,
      );
      assert.equal(fake.jobs.length, 1);
      assert.ok(!String(fake.jobs[0]?.opts?.jobId ?? '').includes(':'));
    } finally {
      setOutboundQueue('email', null);
    }
  });
});
