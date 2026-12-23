import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { handleIncomingMessage, handleOwnMessage } from '../channels/message-router';
import { prisma } from '../db/prisma';
import { getAiReplyQueue } from '../queues/ai-reply';
import { encryptStoredSecrets } from '../lib/secrets-backfill';
import { decryptSecret, isEncrypted } from '../lib/secrets';
import {
  MAX_AI_REPLIES_PER_CONVERSATION_HOUR,
  escalateFailedReply,
  processAiReplyJob,
} from './ai-reply.worker';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET!, logger: false });
}

async function register(app: FastifyInstance) {
  const email = `${unique('admin')}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { companyName: 'Robusta', name: 'Admin', email, password: TEST_PASSWORD, acceptedTerms: true },
  });
  assert.equal(res.statusCode, 201, res.body);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { token: res.json<{ token: string }>().token, tenantId: user.tenantId, userId: user.id, passwordHash: user.passwordHash };
}

async function whatsappChat(tenantId: string, phone = unique('549351')) {
  const channel = await prisma.channel.create({
    data: { tenantId, type: 'whatsapp', status: 'connected', config: {} },
  });
  await handleIncomingMessage({
    tenantId,
    channelId: channel.id,
    externalContactId: phone,
    contactName: 'Laura Giménez',
    content: 'Hola',
    externalMessageId: unique('wa'),
    receivedAt: new Date(),
  });
  const conversation = await prisma.conversation.findFirstOrThrow({
    where: { tenantId, channelId: channel.id },
    include: { contact: true },
  });
  return { channel, phone, conversation };
}

describe('atención sin mensajes perdidos (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await getAiReplyQueue().close();
    await app?.close();
    app = undefined;
  });

  it('guarda el nombre y el tipo de mensaje que informa WhatsApp', async () => {
    app = await buildTestApp();
    const { tenantId } = await register(app);
    const { channel, phone, conversation } = await whatsappChat(tenantId);
    assert.equal(conversation.contact.name, 'Laura Giménez');

    await handleIncomingMessage({
      tenantId,
      channelId: channel.id,
      externalContactId: phone,
      content: '',
      contentType: 'audio',
      externalMessageId: unique('wa'),
      receivedAt: new Date(),
    });
    const audio = await prisma.message.findFirstOrThrow({
      where: { conversationId: conversation.id, contentType: 'audio' },
    });
    assert.equal(audio.content, '');
  });

  it('si el dueño contesta desde el teléfono, la IA deja de responder', async () => {
    app = await buildTestApp();
    const { tenantId } = await register(app);
    const { channel, phone, conversation } = await whatsappChat(tenantId);
    const own = {
      tenantId,
      channelId: channel.id,
      externalContactId: phone,
      content: 'Hola Laura, soy Franco',
      externalMessageId: unique('wa-own'),
      receivedAt: new Date(),
    };
    await handleOwnMessage(own);
    await handleOwnMessage(own);

    const stored = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      include: { messages: true },
    });
    assert.equal(stored.status, 'human');
    assert.equal(stored.messages.filter((message) => message.sender === 'human').length, 1);

    // Un chat personal que no existe en Kora no se guarda.
    await handleOwnMessage({ ...own, externalContactId: unique('549'), externalMessageId: unique('wa-own') });
    assert.equal(await prisma.contact.count({ where: { tenantId } }), 1);
  });

  it('si la respuesta no se pudo enviar, la conversación pasa a una persona', async () => {
    app = await buildTestApp();
    const { tenantId } = await register(app);
    const { conversation } = await whatsappChat(tenantId);
    await escalateFailedReply(conversation.id);
    const stored = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(stored.status, 'needs_human');
    assert.equal(stored.escalationReason, 'error_envio');
  });

  it('corta un bucle: pasado el tope por hora no llama al modelo y deriva', async () => {
    app = await buildTestApp();
    const { tenantId } = await register(app);
    const channel = await prisma.channel.create({
      data: { tenantId, type: 'webchat', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: { tenantId, channelId: channel.id, externalId: unique('visitante'), name: 'Bot ajeno' },
    });
    const conversation = await prisma.conversation.create({
      data: { tenantId, channelId: channel.id, contactId: contact.id, status: 'bot' },
    });
    await prisma.message.createMany({
      data: Array.from({ length: MAX_AI_REPLIES_PER_CONVERSATION_HOUR }, () => ({
        tenantId,
        conversationId: conversation.id,
        direction: 'out' as const,
        sender: 'bot' as const,
        content: 'ok',
      })),
    });
    let calls = 0;
    await processAiReplyJob({ data: { conversationId: conversation.id } } as never, undefined, 'all', {
      generateReply: async () => {
        calls += 1;
        return { reply: 'otra más' };
      },
    });
    const stored = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(calls, 0);
    assert.equal(stored.escalationReason, 'tope_mensajes');
  });

  it('asigna a una persona de la empresa, y un integrante no puede tocar los canales', async () => {
    app = await buildTestApp();
    const admin = await register(app);
    const other = await register(app);
    const { conversation } = await whatsappChat(admin.tenantId);
    const email = `${unique('agente')}@example.com`;
    const agent = await prisma.user.create({
      data: { tenantId: admin.tenantId, email, name: 'Fede', role: 'agent', passwordHash: admin.passwordHash },
    });
    const assign = (userId: string) =>
      app!.inject({
        method: 'PUT',
        url: `/conversations/${conversation.id}/assignee`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { userId },
      });
    assert.equal((await assign(other.userId)).statusCode, 404);
    const assigned = await assign(agent.id);
    assert.equal(assigned.statusCode, 200, assigned.body);
    assert.equal(assigned.json<{ assignedUserId: string; status: string }>().assignedUserId, agent.id);
    assert.equal(assigned.json<{ status: string }>().status, 'human');

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: TEST_PASSWORD },
    });
    const agentToken = login.json<{ token: string }>().token;
    for (const channel of ['whatsapp', 'email', 'telegram', 'webchat']) {
      const res = await app.inject({
        method: 'POST',
        url: `/channels/${channel}/disconnect`,
        headers: { authorization: `Bearer ${agentToken}` },
      });
      assert.equal(res.statusCode, 403, `${channel}: ${res.body}`);
    }
  });

  it('cifra las credenciales que ya estaban guardadas', async () => {
    app = await buildTestApp();
    const { tenantId } = await register(app);
    const previous = process.env.SECRETS_KEY;
    try {
      delete process.env.SECRETS_KEY;
      await prisma.paymentIntegration.create({ data: { tenantId, accessToken: 'APP_USR-viejo' } });
      const channel = await prisma.channel.create({
        data: { tenantId, type: 'email', status: 'connected', config: { user: 'a@x.com', password: 'clave' } },
      });
      process.env.SECRETS_KEY = 'clave-de-prueba-con-mas-de-32-caracteres';
      assert.equal(await encryptStoredSecrets(tenantId), 2);
      assert.equal(await encryptStoredSecrets(tenantId), 0);

      const payment = await prisma.paymentIntegration.findUniqueOrThrow({ where: { tenantId } });
      assert.ok(isEncrypted(payment.accessToken));
      assert.equal(decryptSecret(payment.accessToken), 'APP_USR-viejo');
      const stored = await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
      const config = stored.config as { user: string; password: string };
      assert.equal(config.user, 'a@x.com');
      assert.equal(decryptSecret(config.password), 'clave');
    } finally {
      if (previous === undefined) delete process.env.SECRETS_KEY;
      else process.env.SECRETS_KEY = previous;
    }
  });
});
