import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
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
  return { token: body.token, email, tenantId: user.tenantId };
}

async function connectWebChat(app: FastifyInstance, token: string, greeting = 'Hola desde el test') {
  const res = await app.inject({
    method: 'POST',
    url: '/channels/webchat/connect',
    headers: { authorization: `Bearer ${token}` },
    payload: { greeting, accentColor: '#4f46e5' },
  });
  assert.equal(res.statusCode, 200, `connect falló: ${res.body}`);
  return res.json<{ channelId: string; status: string; greeting: string; accentColor: string }>();
}

interface StartBody {
  visitorToken: string;
  conversationId: string;
  greeting: string;
  accentColor: string;
}

describe('chat web embebido (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('start sin canal conectado devuelve 404', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Webchat Sin Canal');

    const res = await app.inject({
      method: 'POST',
      url: `/widget/${admin.tenantId}/start`,
      payload: {},
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json<{ error: string }>().error, 'channel_not_connected');
  });

  it('start sin visitorToken crea contacto y conversación nuevos', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Webchat Alta');
    const connected = await connectWebChat(app, admin.token, 'Bienvenido al chat');

    const res = await app.inject({
      method: 'POST',
      url: `/widget/${admin.tenantId}/start`,
      payload: {},
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<StartBody>();
    assert.equal(body.greeting, 'Bienvenido al chat');
    assert.equal(body.accentColor, '#4f46e5');
    assert.equal(typeof body.visitorToken, 'string');
    assert.ok(body.visitorToken.length >= 16);

    const contact = await prisma.contact.findFirstOrThrow({
      where: { tenantId: admin.tenantId, externalId: body.visitorToken },
    });
    assert.equal(contact.name, 'Visitante web');
    assert.equal(contact.channelId, connected.channelId);

    const conversation = await prisma.conversation.findFirstOrThrow({
      where: { id: body.conversationId, tenantId: admin.tenantId },
    });
    assert.equal(conversation.status, 'bot');
    assert.equal(conversation.contactId, contact.id);
    assert.equal(conversation.channelId, connected.channelId);
  });

  it('start con un visitorToken válido retoma la misma conversación', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Webchat Retoma');
    await connectWebChat(app, admin.token);

    const first = await app.inject({
      method: 'POST',
      url: `/widget/${admin.tenantId}/start`,
      payload: {},
    });
    assert.equal(first.statusCode, 200, first.body);
    const started = first.json<StartBody>();

    const again = await app.inject({
      method: 'POST',
      url: `/widget/${admin.tenantId}/start`,
      payload: { visitorToken: started.visitorToken },
    });
    assert.equal(again.statusCode, 200, again.body);
    const resumed = again.json<StartBody>();
    assert.equal(resumed.visitorToken, started.visitorToken);
    assert.equal(resumed.conversationId, started.conversationId);

    await prisma.conversation.update({
      where: { id: started.conversationId },
      data: { status: 'closed' },
    });

    const afterClose = await app.inject({
      method: 'POST',
      url: `/widget/${admin.tenantId}/start`,
      payload: { visitorToken: started.visitorToken },
    });
    assert.equal(afterClose.statusCode, 200, afterClose.body);
    const reopened = afterClose.json<StartBody>();
    assert.equal(reopened.visitorToken, started.visitorToken);
    assert.notEqual(reopened.conversationId, started.conversationId);

    const contacts = await prisma.contact.count({
      where: { tenantId: admin.tenantId, externalId: started.visitorToken },
    });
    assert.equal(contacts, 1);
  });

  it('POST messages de un visitante válido queda guardado y encola la IA si está en bot', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Webchat Mensaje');
    await connectWebChat(app, admin.token);

    const started = (
      await app.inject({
        method: 'POST',
        url: `/widget/${admin.tenantId}/start`,
        payload: {},
      })
    ).json<StartBody>();

    const sent = await app.inject({
      method: 'POST',
      url: `/widget/${admin.tenantId}/messages`,
      payload: { visitorToken: started.visitorToken, content: 'Hola, necesito ayuda' },
    });
    assert.equal(sent.statusCode, 201, sent.body);

    const stored = await prisma.message.findFirstOrThrow({
      where: { conversationId: started.conversationId, tenantId: admin.tenantId },
    });
    assert.equal(stored.direction, 'in');
    assert.equal(stored.sender, 'contact');
    assert.equal(stored.content, 'Hola, necesito ayuda');

    const job = await getAiReplyQueue().getJob(`ai-reply-${stored.id}`);
    assert.ok(job, 'el mensaje en bot tiene que encolar ai-reply');
    assert.equal(job.data.conversationId, started.conversationId);
    assert.equal(job.data.messageId, stored.id);
    await job.remove();
  });

  it('GET messages con after solo devuelve los posteriores', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Webchat Polling');
    await connectWebChat(app, admin.token);

    const started = (
      await app.inject({
        method: 'POST',
        url: `/widget/${admin.tenantId}/start`,
        payload: {},
      })
    ).json<StartBody>();

    const sent = await app.inject({
      method: 'POST',
      url: `/widget/${admin.tenantId}/messages`,
      payload: { visitorToken: started.visitorToken, content: 'Primer mensaje' },
    });
    assert.equal(sent.statusCode, 201, sent.body);

    const first = await prisma.message.findFirstOrThrow({
      where: { conversationId: started.conversationId, content: 'Primer mensaje' },
    });
    await prisma.message.create({
      data: {
        conversationId: started.conversationId,
        tenantId: admin.tenantId,
        direction: 'out',
        sender: 'human',
        content: 'Respuesta del equipo',
        createdAt: new Date(first.createdAt.getTime() + 1000),
      },
    });

    const listed = await app.inject({
      method: 'GET',
      url: `/widget/${admin.tenantId}/messages?visitorToken=${encodeURIComponent(started.visitorToken)}&after=${encodeURIComponent(first.createdAt.toISOString())}`,
    });
    assert.equal(listed.statusCode, 200, listed.body);
    const body = listed.json<{
      messages: Array<{ direction: string; sender: string; content: string; createdAt: string }>;
    }>();
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0]?.content, 'Respuesta del equipo');
    assert.equal(body.messages[0]?.direction, 'out');
    assert.equal(body.messages[0]?.sender, 'human');

    const job = await getAiReplyQueue().getJob(`ai-reply-${first.id}`);
    await job?.remove();
  });

  it('un visitorToken de un tenant no sirve para otro', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Webchat Tenant A');
    const tenantB = await registerTenant(app, 'Webchat Tenant B');
    await connectWebChat(app, tenantA.token);
    await connectWebChat(app, tenantB.token);

    const started = (
      await app.inject({
        method: 'POST',
        url: `/widget/${tenantA.tenantId}/start`,
        payload: {},
      })
    ).json<StartBody>();

    const postOnB = await app.inject({
      method: 'POST',
      url: `/widget/${tenantB.tenantId}/messages`,
      payload: { visitorToken: started.visitorToken, content: 'No debería entrar' },
    });
    assert.equal(postOnB.statusCode, 404);
    assert.equal(postOnB.json<{ error: string }>().error, 'visitor_not_found');

    const getOnB = await app.inject({
      method: 'GET',
      url: `/widget/${tenantB.tenantId}/messages?visitorToken=${encodeURIComponent(started.visitorToken)}`,
    });
    assert.equal(getOnB.statusCode, 404);
    assert.equal(getOnB.json<{ error: string }>().error, 'visitor_not_found');

    const startOnB = await app.inject({
      method: 'POST',
      url: `/widget/${tenantB.tenantId}/start`,
      payload: { visitorToken: started.visitorToken },
    });
    assert.equal(startOnB.statusCode, 200, startOnB.body);
    const other = startOnB.json<StartBody>();
    assert.notEqual(other.visitorToken, started.visitorToken);
    assert.notEqual(other.conversationId, started.conversationId);

    const leaked = await prisma.message.count({
      where: { tenantId: tenantB.tenantId, content: 'No debería entrar' },
    });
    assert.equal(leaked, 0);
  });
});
