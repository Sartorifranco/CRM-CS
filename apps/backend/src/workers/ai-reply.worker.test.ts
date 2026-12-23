import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { processAiReplyJob } from './ai-reply.worker';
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
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { tenantId: user.tenantId };
}

describe('ai-reply worker: handoffMessage', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('con handoffMessage y auto_resolve envía el mensaje y deja la conversación derivada', async () => {
    app = await buildTestApp();
    const { tenantId } = await registerTenant(app, 'Handoff Auto');

    const profile = await prisma.agentProfile.findFirstOrThrow({
      where: { tenantId, isDefault: true },
    });
    assert.equal(profile.autonomyLevel, 'auto_resolve');

    const channel = await prisma.channel.create({
      data: { tenantId, type: 'webchat', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: {
        tenantId,
        channelId: channel.id,
        externalId: unique('contacto'),
        name: 'Cliente',
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'bot',
        agentProfileId: profile.id,
      },
    });
    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        tenantId,
        direction: 'in',
        sender: 'contact',
        content: 'Quiero hablar con alguien',
      },
    });

    await processAiReplyJob(
      { data: { conversationId: conversation.id, messageId: message.id } } as never,
      undefined,
      'all',
      {
        generateReply: async () => ({
          escalate: true,
          reason: 'derivado_ia:pide_persona',
          handoffMessage: 'Te paso con una persona del equipo.',
        }),
      },
    );

    const stored = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
    });
    assert.equal(stored.status, 'needs_human');
    assert.equal(stored.escalationReason, 'derivado_ia:pide_persona');
    const botMsgs = stored.messages.filter((item) => item.sender === 'bot');
    assert.equal(botMsgs.length, 1);
    assert.equal(botMsgs[0].content, 'Te paso con una persona del equipo.');
  });

  it('con handoffMessage y requires_approval no envía mensaje automático', async () => {
    app = await buildTestApp();
    const { tenantId } = await registerTenant(app, 'Handoff Aprob');

    const profile = await prisma.agentProfile.findFirstOrThrow({
      where: { tenantId, isDefault: true },
    });
    await prisma.agentProfile.update({
      where: { id: profile.id },
      data: { autonomyLevel: 'requires_approval' },
    });

    const channel = await prisma.channel.create({
      data: { tenantId, type: 'webchat', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: {
        tenantId,
        channelId: channel.id,
        externalId: unique('contacto'),
        name: 'Cliente',
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'bot',
        agentProfileId: profile.id,
      },
    });
    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        tenantId,
        direction: 'in',
        sender: 'contact',
        content: 'Quiero un humano',
      },
    });

    await processAiReplyJob(
      { data: { conversationId: conversation.id, messageId: message.id } } as never,
      undefined,
      'all',
      {
        generateReply: async () => ({
          escalate: true,
          reason: 'derivado_ia:reclamo',
          handoffMessage: 'No deberías ver este mensaje.',
        }),
      },
    );

    const stored = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      include: { messages: true },
    });
    assert.equal(stored.status, 'needs_human');
    assert.equal(stored.escalationReason, 'derivado_ia:reclamo');
    assert.equal(stored.messages.filter((item) => item.sender === 'bot').length, 0);
  });
});
