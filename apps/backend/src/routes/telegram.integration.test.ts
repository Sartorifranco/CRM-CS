import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { pollTelegramChannel } from '../channels/telegram/poll';
import { messagesFromUpdates, setTelegramFetch, type TelegramFetch } from '../channels/telegram/telegram-api';
import { getTelegramPollQueue } from '../queues/telegram';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

const VALID_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

after(async () => {
  setTelegramFetch(null);
  await getTelegramPollQueue().close();
});

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET!, logger: false });
}

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function configOf(value: unknown): { botToken?: string; updateOffset?: number } {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as { botToken?: string; updateOffset?: number };
  }
  return {};
}

function telegramFetch(handler: (url: string) => Response | Promise<Response>): TelegramFetch {
  return async (url) => {
    if (!url.startsWith('https://api.telegram.org/bot')) {
      throw new Error('host de Telegram inesperado');
    }
    return handler(url);
  };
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

describe('canal de Telegram (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    setTelegramFetch(null);
    await app?.close();
    app = undefined;
  });

  it('de un update se queda con el texto y avanza el offset', () => {
    const parsed = messagesFromUpdates({
      ok: true,
      result: [
        {
          update_id: 4,
          message: { chat: { id: -100 }, date: 1_700_000_000, text: 'hola' },
        },
        { update_id: 5, message: { chat: { id: 1 }, date: 1_700_000_001, photo: [] } },
      ],
    });
    assert.equal(parsed.messages.length, 1);
    assert.equal(parsed.messages[0]?.externalContactId, '-100');
    assert.equal(parsed.messages[0]?.content, 'hola');
    assert.equal(parsed.messages[0]?.externalMessageId, '4');
    assert.equal(parsed.messages[0]?.receivedAt.toISOString(), new Date(1_700_000_000 * 1000).toISOString());
    assert.equal(parsed.nextOffset, 6);
  });

  it('conectar con un token válido guarda el canal connected y no devuelve el token', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Telegram Alta');
    setTelegramFetch(
      telegramFetch((url) => {
        assert.ok(url.endsWith('/getMe'));
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: 'kora_bot' } });
      }),
    );

    const res = await app.inject({
      method: 'POST',
      url: '/channels/telegram/connect',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { botToken: VALID_TOKEN },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<{ channelId: string; status: string }>();
    assert.equal(body.status, 'connected');
    assert.equal(JSON.stringify(body).includes(VALID_TOKEN), false);

    const channel = await prisma.channel.findFirstOrThrow({
      where: { id: body.channelId, tenantId: admin.tenantId, type: 'telegram' },
    });
    assert.equal(channel.status, 'connected');
    const config = configOf(channel.config);
    assert.equal(config.botToken, VALID_TOKEN);
    assert.equal(config.updateOffset, 0);

    const listed = await app.inject({
      method: 'GET',
      url: '/channels',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.body.includes(VALID_TOKEN), false);

    const disconnect = await app.inject({
      method: 'POST',
      url: '/channels/telegram/disconnect',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(disconnect.statusCode, 200, disconnect.body);
    assert.equal(disconnect.json<{ status: string }>().status, 'disconnected');
    const afterDisconnect = await prisma.channel.findFirstOrThrow({ where: { id: channel.id } });
    assert.equal(afterDisconnect.status, 'disconnected');
  });

  it('un token rechazado por Telegram deja el canal en error y no lo conecta', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Telegram Token Malo');
    setTelegramFetch(telegramFetch(() => jsonResponse({ ok: false, description: 'Unauthorized' }, 401)));

    const res = await app.inject({
      method: 'POST',
      url: '/channels/telegram/connect',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { botToken: VALID_TOKEN },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json<{ error: string }>().error, 'invalid_bot_token');

    const channel = await prisma.channel.findFirst({
      where: { tenantId: admin.tenantId, type: 'telegram' },
    });
    assert.equal(channel?.status, 'error');
  });

  it('desconectar sin canal devuelve 404', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Telegram Sin Canal');
    const res = await app.inject({
      method: 'POST',
      url: '/channels/telegram/disconnect',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json<{ error: string }>().error, 'channel_not_found');
  });

  it('no deja desconectar el canal de Telegram de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Telegram Tenant A');
    const tenantB = await registerTenant(app, 'Telegram Tenant B');
    setTelegramFetch(
      telegramFetch(() => jsonResponse({ ok: true, result: { id: 2, is_bot: true, username: 'b_bot' } })),
    );

    const connectB = await app.inject({
      method: 'POST',
      url: '/channels/telegram/connect',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: { botToken: VALID_TOKEN },
    });
    assert.equal(connectB.statusCode, 200, connectB.body);
    const channelBId = connectB.json<{ channelId: string }>().channelId;

    const disconnectFromA = await app.inject({
      method: 'POST',
      url: '/channels/telegram/disconnect',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(disconnectFromA.statusCode, 404);

    const listedA = await app.inject({
      method: 'GET',
      url: '/channels',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(listedA.body.includes(channelBId), false);

    const channelB = await prisma.channel.findFirst({
      where: { tenantId: tenantB.tenantId, type: 'telegram' },
    });
    assert.equal(channelB?.status, 'connected');

    const disconnectB = await app.inject({
      method: 'POST',
      url: '/channels/telegram/disconnect',
      headers: { authorization: `Bearer ${tenantB.token}` },
    });
    assert.equal(disconnectB.statusCode, 200, disconnectB.body);
  });

  it('el poll entrega el texto y guarda el offset siguiente', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Telegram Poll');
    let updatesCalls = 0;
    setTelegramFetch(
      telegramFetch((url) => {
        if (url.endsWith('/getMe')) {
          return jsonResponse({ ok: true, result: { id: 3, is_bot: true, username: 'poll_bot' } });
        }
        if (url.includes('/getUpdates')) {
          updatesCalls += 1;
          assert.match(url, /offset=0/);
          assert.match(url, /timeout=0/);
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 10,
                message: { chat: { id: 555 }, date: 1_700_000_000, text: 'hola' },
              },
              { update_id: 11, message: { chat: { id: 555 }, date: 1_700_000_001 } },
            ],
          });
        }
        throw new Error('método de Telegram inesperado');
      }),
    );

    const connect = await app.inject({
      method: 'POST',
      url: '/channels/telegram/connect',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { botToken: VALID_TOKEN },
    });
    assert.equal(connect.statusCode, 200, connect.body);
    const channelId = connect.json<{ channelId: string }>().channelId;

    const delivered: Array<{ content: string; externalContactId: string; externalMessageId: string }> = [];
    await pollTelegramChannel({
      tenantId: admin.tenantId,
      channelId,
      deliver: async (message) => {
        delivered.push({
          content: message.content,
          externalContactId: message.externalContactId,
          externalMessageId: message.externalMessageId,
        });
      },
    });

    assert.equal(updatesCalls, 1);
    assert.deepEqual(delivered, [
      { content: 'hola', externalContactId: '555', externalMessageId: '10' },
    ]);
    const channel = await prisma.channel.findFirstOrThrow({ where: { id: channelId } });
    assert.equal(configOf(channel.config).updateOffset, 12);

    setTelegramFetch(telegramFetch(() => {
      throw new Error('network down');
    }));
    await pollTelegramChannel({
      tenantId: admin.tenantId,
      channelId,
      deliver: async () => {
        assert.fail('no debería entregar si Telegram no responde');
      },
    });
    const unchanged = await prisma.channel.findFirstOrThrow({ where: { id: channelId } });
    assert.equal(unchanged.status, 'connected');
    assert.equal(configOf(unchanged.config).updateOffset, 12);

    await app.inject({
      method: 'POST',
      url: '/channels/telegram/disconnect',
      headers: { authorization: `Bearer ${admin.token}` },
    });
  });
});
