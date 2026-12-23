import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { UnrecoverableError } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import {
  closeOutboundQueues,
  outboundJobId,
  setOutboundQueue,
  type OutboundMessageJobData,
  type OutboundQueueLike,
} from '../queues/outbound-message';
import { processOutboundMessageJob } from './outbound-message';
import { telegramAdapter } from '../channels/telegram/TelegramAdapter';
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
  return { token: body.token, tenantId: user.tenantId, userId: user.id };
}

function fakeOutboundQueue(options: { fail?: boolean } = {}): {
  jobs: Array<{ name: string; data: OutboundMessageJobData; opts?: { jobId?: string } }>;
  queue: OutboundQueueLike;
} {
  const jobs: Array<{ name: string; data: OutboundMessageJobData; opts?: { jobId?: string } }> = [];
  return {
    jobs,
    queue: {
      add: async (name, data, opts) => {
        if (options.fail) {
          throw new Error('redis_down');
        }
        jobs.push({ name, data, opts });
      },
      close: async () => undefined,
      getJob: async () => null,
    },
  };
}

async function seedOutboundMessage(params: {
  tenantId: string;
  channelType: 'whatsapp' | 'email';
  externalId: string;
  content?: string;
  deliveryStatus?: 'pending' | 'sent' | 'failed';
  deliverySubject?: string;
}) {
  const channel = await prisma.channel.create({
    data: {
      tenantId: params.tenantId,
      type: params.channelType,
      status: 'connected',
      config: {},
    },
  });
  const contact = await prisma.contact.create({
    data: {
      tenantId: params.tenantId,
      channelId: channel.id,
      externalId: params.externalId,
      name: 'Contacto',
    },
  });
  const conversation = await prisma.conversation.create({
    data: {
      tenantId: params.tenantId,
      channelId: channel.id,
      contactId: contact.id,
      status: 'human',
    },
  });
  const message = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      tenantId: params.tenantId,
      direction: 'out',
      sender: 'human',
      content: params.content ?? 'Hola',
      contentType: 'text',
      deliveryStatus: params.deliveryStatus ?? 'pending',
      ...(params.deliverySubject ? { deliverySubject: params.deliverySubject } : {}),
    },
  });
  return { channel, contact, conversation, message };
}

describe('outboundJobId', () => {
  it('no usa ":" y el reintento agrega _retry_', () => {
    const messageId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const normal = outboundJobId(messageId);
    assert.equal(normal, messageId);
    assert.ok(!normal.includes(':'));

    const retry = outboundJobId(messageId, true);
    assert.ok(retry.startsWith(`${messageId}_retry_`));
    assert.ok(!retry.includes(':'));
    assert.match(retry, /_retry_\d+$/);
  });
});

describe('processOutboundMessageJob', () => {
  it('éxito → sent y limpia deliveryError', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `Out ${Date.now()}`, plan: 'trial' },
    });
    const { message } = await seedOutboundMessage({
      tenantId: tenant.id,
      channelType: 'whatsapp',
      externalId: '5493515551234',
      deliveryStatus: 'pending',
    });
    await prisma.message.update({
      where: { id: message.id },
      data: { deliveryError: 'error viejo' },
    });

    let sentTo: string | null = null;
    await processOutboundMessageJob(
      { data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } },
      {
        sendWhatsApp: async (_t, to, content) => {
          sentTo = to;
          assert.equal(content, 'Hola');
        },
      },
    );

    assert.equal(sentTo, '5493515551234');
    const updated = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    assert.equal(updated.deliveryStatus, 'sent');
    assert.equal(updated.deliveryError, null);
  });

  it('ya sent → no reenvía', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `OutSent ${Date.now()}`, plan: 'trial' },
    });
    const { message } = await seedOutboundMessage({
      tenantId: tenant.id,
      channelType: 'whatsapp',
      externalId: '5493515559999',
      deliveryStatus: 'sent',
    });

    let calls = 0;
    await processOutboundMessageJob(
      { data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } },
      {
        sendWhatsApp: async () => {
          calls += 1;
        },
      },
    );
    assert.equal(calls, 0);
  });

  it('último intento → failed', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `OutFail ${Date.now()}`, plan: 'trial' },
    });
    const { message } = await seedOutboundMessage({
      tenantId: tenant.id,
      channelType: 'whatsapp',
      externalId: '5493515550001',
      deliveryStatus: 'pending',
    });

    await assert.rejects(
      () =>
        processOutboundMessageJob(
          { data: { messageId: message.id }, attemptsMade: 4, opts: { attempts: 5 } },
          {
            sendWhatsApp: async () => {
              throw new Error('El cliente de WhatsApp no está conectado');
            },
          },
        ),
      /no está conectado/,
    );

    const updated = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    assert.equal(updated.deliveryStatus, 'failed');
    assert.match(updated.deliveryError ?? '', /no está conectado/);
  });

  it('UnrecoverableError → failed', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `OutUnrec ${Date.now()}`, plan: 'trial' },
    });
    const { message } = await seedOutboundMessage({
      tenantId: tenant.id,
      channelType: 'whatsapp',
      externalId: 'xx',
      deliveryStatus: 'pending',
    });

    await assert.rejects(
      () =>
        processOutboundMessageJob(
          { data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } },
          {},
        ),
      (err: unknown) => err instanceof UnrecoverableError,
    );

    const updated = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    assert.equal(updated.deliveryStatus, 'failed');
    assert.match(updated.deliveryError ?? '', /inválido/i);
  });

  it('email usa deliverySubject', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `OutEmail ${Date.now()}`, plan: 'trial' },
    });
    const { message } = await seedOutboundMessage({
      tenantId: tenant.id,
      channelType: 'email',
      externalId: 'cliente@example.com',
      deliverySubject: 'Asunto guardado',
      content: 'Cuerpo',
    });

    let seenSubject: string | undefined;
    await processOutboundMessageJob(
      { data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } },
      {
        sendEmail: async (_t, to, content, subject) => {
          assert.equal(to, 'cliente@example.com');
          assert.equal(content, 'Cuerpo');
          seenSubject = subject;
        },
      },
    );
    assert.equal(seenSubject, 'Asunto guardado');
    const updated = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    assert.equal(updated.deliveryStatus, 'sent');
  });

  it('WhatsApp: no normaliza el número (se manda tal cual, también ids de 10 o más de 15 dígitos)', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `OutRaw ${Date.now()}`, plan: 'trial' },
    });
    for (const externalId of ['3515551234', '1234567890123456789']) {
      const { message } = await seedOutboundMessage({
        tenantId: tenant.id,
        channelType: 'whatsapp',
        externalId,
      });
      let sentTo: string | null = null;
      await processOutboundMessageJob(
        { data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } },
        {
          sendWhatsApp: async (_t, to) => {
            sentTo = to;
          },
        },
      );
      assert.equal(sentTo, externalId);
      const updated = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
      assert.equal(updated.deliveryStatus, 'sent');
    }
  });

  it('WhatsApp: externalId sin dígitos → failed y UnrecoverableError', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `OutNoDigits ${Date.now()}`, plan: 'trial' },
    });
    const { message } = await seedOutboundMessage({
      tenantId: tenant.id,
      channelType: 'whatsapp',
      externalId: 'sin-numero',
    });
    await assert.rejects(
      () =>
        processOutboundMessageJob(
          { data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } },
          { sendWhatsApp: async () => assert.fail('no debe enviar') },
        ),
      UnrecoverableError,
    );
    const updated = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    assert.equal(updated.deliveryStatus, 'failed');
    assert.match(updated.deliveryError ?? '', /inválido/);
  });

  it('canal inexistente → failed inmediato y UnrecoverableError (sin reintentos)', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `OutNoChan ${Date.now()}`, plan: 'trial' },
    });
    const { message } = await seedOutboundMessage({
      tenantId: tenant.id,
      channelType: 'email',
      externalId: 'cliente@example.com',
    });
    await assert.rejects(
      () =>
        processOutboundMessageJob(
          { data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } },
          {
            hasChannel: async () => false,
            sendEmail: async () => assert.fail('no debe enviar'),
          },
        ),
      UnrecoverableError,
    );
    const updated = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    assert.equal(updated.deliveryStatus, 'failed');
    assert.match(updated.deliveryError ?? '', /canal no está configurado/);
  });

  it('canal existente pero desconectado → reintenta (sigue pending hasta el último intento)', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `OutDisc ${Date.now()}`, plan: 'trial' },
    });
    const { message } = await seedOutboundMessage({
      tenantId: tenant.id,
      channelType: 'email',
      externalId: 'cliente@example.com',
    });
    await assert.rejects(
      () =>
        processOutboundMessageJob(
          { data: { messageId: message.id }, attemptsMade: 0, opts: { attempts: 5 } },
          {
            sendEmail: async () => {
              throw new Error('El canal de email no está conectado');
            },
          },
        ),
      (error: Error) => !(error instanceof UnrecoverableError),
    );
    const updated = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    assert.equal(updated.deliveryStatus, 'pending');
  });

  it('aislamiento por tenant: no procesa mensaje de otro tenant por id cruzado', async () => {
    const tenantA = await prisma.tenant.create({
      data: { name: `OutA ${Date.now()}`, plan: 'trial' },
    });
    const tenantB = await prisma.tenant.create({
      data: { name: `OutB ${Date.now()}`, plan: 'trial' },
    });
    const seeded = await seedOutboundMessage({
      tenantId: tenantA.id,
      channelType: 'whatsapp',
      externalId: '5493515557777',
    });

    // El job solo lleva messageId; el procesador filtra por el tenantId del mensaje.
    let sentTenant: string | null = null;
    await processOutboundMessageJob(
      { data: { messageId: seeded.message.id }, attemptsMade: 0, opts: { attempts: 5 } },
      {
        sendWhatsApp: async (tenantId) => {
          sentTenant = tenantId;
          assert.notEqual(tenantId, tenantB.id);
        },
      },
    );
    assert.equal(sentTenant, tenantA.id);

    const foreign = await prisma.message.findFirst({
      where: { id: seeded.message.id, tenantId: tenantB.id },
    });
    assert.equal(foreign, null);
  });
});

describe('outbound routes: retry y redis caído', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await closeOutboundQueues();
    await app?.close();
    app = undefined;
  });

  it('retry solo para failed (409 si no falló); 404 de otro tenant', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Retry Own');
    const other = await registerTenant(app, 'Retry Other');

    const { conversation, message } = await seedOutboundMessage({
      tenantId: admin.tenantId,
      channelType: 'whatsapp',
      externalId: '5493515554321',
      deliveryStatus: 'failed',
    });
    await prisma.message.update({
      where: { id: message.id },
      data: { deliveryError: 'falló antes' },
    });

    const pendingMsg = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        tenantId: admin.tenantId,
        direction: 'out',
        sender: 'human',
        content: 'Pendiente',
        contentType: 'text',
        deliveryStatus: 'pending',
      },
    });

    const fake = fakeOutboundQueue();
    setOutboundQueue('whatsapp', fake.queue);

    const badPending = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/messages/${pendingMsg.id}/retry`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(badPending.statusCode, 409);

    const crossTenant = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/messages/${message.id}/retry`,
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert.equal(crossTenant.statusCode, 404);

    const ok = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/messages/${message.id}/retry`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    const body = ok.json<{ deliveryStatus: string; deliveryError: string | null; id: string }>();
    assert.equal(body.deliveryStatus, 'pending');
    assert.equal(body.deliveryError, null);
    assert.equal(fake.jobs.length, 1);
    assert.equal(fake.jobs[0]?.data.messageId, message.id);
    assert.ok(String(fake.jobs[0]?.opts?.jobId).startsWith(`${message.id}_retry_`));
    assert.ok(!String(fake.jobs[0]?.opts?.jobId).includes(':'));

    const audit = await prisma.auditLog.findFirst({
      where: { tenantId: admin.tenantId, action: 'message.retry', entityId: message.id },
    });
    assert.ok(audit);
  });

  it('retry: doble clic → un solo envío encolado y 409 en el segundo', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Retry Double');
    const { conversation, message } = await seedOutboundMessage({
      tenantId: admin.tenantId,
      channelType: 'email',
      externalId: 'doble@example.com',
      deliveryStatus: 'failed',
    });
    const fake = fakeOutboundQueue();
    setOutboundQueue('email', fake.queue);

    const url = `/conversations/${conversation.id}/messages/${message.id}/retry`;
    const headers = { authorization: `Bearer ${admin.token}` };
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url, headers }),
      app.inject({ method: 'POST', url, headers }),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    assert.deepEqual(codes, [200, 409], `${a.body} / ${b.body}`);
    assert.equal(fake.jobs.length, 1);
  });

  it('retry: un mensaje failed de Telegram devuelve 404 (no se reintenta por cola)', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Retry Telegram');
    const channel = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'telegram', status: 'connected', config: {} },
    });
    const contact = await prisma.contact.create({
      data: { tenantId: admin.tenantId, channelId: channel.id, externalId: '12345', name: 'T' },
    });
    const conversation = await prisma.conversation.create({
      data: { tenantId: admin.tenantId, channelId: channel.id, contactId: contact.id, status: 'human' },
    });
    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        tenantId: admin.tenantId,
        direction: 'out',
        sender: 'human',
        content: 'x',
        contentType: 'text',
        deliveryStatus: 'failed',
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/messages/${message.id}/retry`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(res.statusCode, 404);
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    assert.equal(stored.deliveryStatus, 'failed');
  });

  it('Redis caído → mensaje failed sin 502', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Redis Caido');
    const conversation = await (async () => {
      const channel = await prisma.channel.create({
        data: { tenantId: admin.tenantId, type: 'whatsapp', status: 'connected', config: {} },
      });
      const contact = await prisma.contact.create({
        data: {
          tenantId: admin.tenantId,
          channelId: channel.id,
          externalId: '5493515558888',
          name: 'X',
        },
      });
      return prisma.conversation.create({
        data: {
          tenantId: admin.tenantId,
          channelId: channel.id,
          contactId: contact.id,
          status: 'human',
        },
      });
    })();

    setOutboundQueue('whatsapp', fakeOutboundQueue({ fail: true }).queue);

    const sent = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/messages`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { content: 'Hola redis caído' },
    });
    assert.equal(sent.statusCode, 201, sent.body);
    const body = sent.json<{ id: string; deliveryStatus: string; deliveryError: string | null }>();
    assert.equal(body.deliveryStatus, 'failed');
    assert.equal(body.deliveryError, 'No se pudo encolar el envío');
  });

  it('Telegram sigue devolviendo 502 si falla el envío directo', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Telegram 502');
    const channel = await prisma.channel.create({
      data: {
        tenantId: admin.tenantId,
        type: 'telegram',
        status: 'connected',
        config: { botToken: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef' },
      },
    });
    const contact = await prisma.contact.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        externalId: '123456789',
        name: 'Tg',
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        tenantId: admin.tenantId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'human',
      },
    });

    const adapter = telegramAdapter as unknown as {
      sendMessage: (tenantId: string, externalContactId: string, content: string) => Promise<void>;
    };
    const original = adapter.sendMessage.bind(telegramAdapter);
    adapter.sendMessage = async () => {
      throw new Error('Telegram no responde');
    };
    try {
      const sent = await app.inject({
        method: 'POST',
        url: `/conversations/${conversation.id}/messages`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { content: 'Hola telegram' },
      });
      assert.equal(sent.statusCode, 502, sent.body);
      assert.equal(sent.json<{ error: string }>().error, 'channel_send_failed');

      const stored = await prisma.message.findFirst({
        where: { conversationId: conversation.id, tenantId: admin.tenantId },
      });
      assert.equal(stored?.deliveryStatus, 'failed');
      assert.match(stored?.deliveryError ?? '', /Telegram no responde/);
    } finally {
      adapter.sendMessage = original;
    }
  });
});
