import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import type { NotificationItem } from './notifications';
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

describe('notificaciones (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('arma la lista del tenant y no cruza con otro', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Notif Tenant A');
    const tenantB = await registerTenant(app, 'Notif Tenant B');

    const channelA = await prisma.channel.create({
      data: { tenantId: tenantA.tenantId, type: 'whatsapp', status: 'connected', config: {} },
    });
    const contactA = await prisma.contact.create({
      data: {
        tenantId: tenantA.tenantId,
        channelId: channelA.id,
        externalId: unique('549351'),
        name: 'Ana',
      },
    });
    const conversationA = await prisma.conversation.create({
      data: {
        tenantId: tenantA.tenantId,
        channelId: channelA.id,
        contactId: contactA.id,
        status: 'needs_human',
        assignedUserId: tenantA.userId,
        escalationReason: 'quiere hablar con alguien',
        escalatedAt: new Date(),
      },
    });
    await prisma.pendingAiReply.create({
      data: {
        tenantId: tenantA.tenantId,
        conversationId: conversationA.id,
        content: 'Borrador de IA',
      },
    });
    await prisma.followUpTask.create({
      data: {
        tenantId: tenantA.tenantId,
        title: 'Llamar hoy',
        dueAt: new Date(),
        assignedUserId: tenantA.userId,
        status: 'pending',
      },
    });
    await prisma.appointment.create({
      data: {
        tenantId: tenantA.tenantId,
        contactId: contactA.id,
        title: 'Demo',
        scheduledAt: new Date(Date.now() + 60 * 60 * 1000),
        status: 'scheduled',
      },
    });

    const channelB = await prisma.channel.create({
      data: { tenantId: tenantB.tenantId, type: 'email', status: 'connected', config: {} },
    });
    const contactB = await prisma.contact.create({
      data: {
        tenantId: tenantB.tenantId,
        channelId: channelB.id,
        externalId: `${unique('otro')}@example.com`,
        name: 'Otro',
      },
    });
    const conversationB = await prisma.conversation.create({
      data: {
        tenantId: tenantB.tenantId,
        channelId: channelB.id,
        contactId: contactB.id,
        status: 'needs_human',
        escalationReason: 'secreto de B',
        escalatedAt: new Date(),
      },
    });
    await prisma.pendingAiReply.create({
      data: {
        tenantId: tenantB.tenantId,
        conversationId: conversationB.id,
        content: 'No debería verse',
      },
    });

    const listA = await app.inject({
      method: 'GET',
      url: '/notifications',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(listA.statusCode, 200, listA.body);
    const itemsA = listA.json<NotificationItem[]>();
    assert.ok(itemsA.length >= 4);
    assert.ok(itemsA.every((item) => !item.id.includes(conversationB.id)));
    assert.ok(itemsA.some((item) => item.type === 'escalated' && item.link.includes(conversationA.id)));
    assert.ok(itemsA.some((item) => item.type === 'assigned'));
    assert.ok(itemsA.some((item) => item.type === 'task_due'));
    assert.ok(itemsA.some((item) => item.type === 'appointment'));
    assert.ok(itemsA.some((item) => item.type === 'pending_ai'));
    for (let i = 1; i < itemsA.length; i += 1) {
      assert.ok(new Date(itemsA[i - 1]!.at).getTime() >= new Date(itemsA[i]!.at).getTime());
    }

    const listB = await app.inject({
      method: 'GET',
      url: '/notifications',
      headers: { authorization: `Bearer ${tenantB.token}` },
    });
    assert.equal(listB.statusCode, 200, listB.body);
    const itemsB = listB.json<NotificationItem[]>();
    assert.ok(itemsB.some((item) => item.type === 'escalated' && item.detail.includes('secreto de B')));
    assert.ok(itemsB.every((item) => !item.id.includes(conversationA.id)));
  });

  it('incluye needs_human con escalatedAt null usando lastMessageAt', async () => {
    app = await buildTestApp();
    const tenant = await registerTenant(app, 'Notif Escalated Null');

    const channel = await prisma.channel.create({
      data: { tenantId: tenant.tenantId, type: 'whatsapp', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: {
        tenantId: tenant.tenantId,
        channelId: channel.id,
        externalId: unique('549351'),
        name: 'Luis',
      },
    });
    const lastMessageAt = new Date('2026-03-15T12:00:00.000Z');
    const conversation = await prisma.conversation.create({
      data: {
        tenantId: tenant.tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'needs_human',
        escalationReason: 'sin timestamp de escalada',
        escalatedAt: null,
        lastMessageAt,
      },
    });

    const list = await app.inject({
      method: 'GET',
      url: '/notifications',
      headers: { authorization: `Bearer ${tenant.token}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    const items = list.json<NotificationItem[]>();
    const escalated = items.find((item) => item.id === `escalated:${conversation.id}`);
    assert.ok(escalated);
    assert.equal(escalated.type, 'escalated');
    assert.equal(escalated.at, lastMessageAt.toISOString());
  });
});
