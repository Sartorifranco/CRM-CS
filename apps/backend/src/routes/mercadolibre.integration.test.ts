import assert from 'node:assert/strict';
import { createServer, type IncomingMessage as HttpRequest, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { mlSession, readMlConfig } from '../channels/mercadolibre/MercadoLibreAdapter';
import { pollMercadoLibreChannel } from '../channels/mercadolibre/poll';
import { closeMercadoLibrePollQueue } from '../queues/mercadolibre';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

const SELLER = '900';
const BUYER = '501';
const BUYER_PACK = '502';

/** Mercado Libre de mentira: guarda lo que se le manda y contesta lo mínimo. */
const fake = {
  answers: [] as Array<{ question_id: number; text: string }>,
  packMessages: [] as Array<{ path: string; body: { text: string; to: { user_id: number } } }>,
  questions: [] as Array<Record<string, unknown>>,
  unreadPacks: [] as string[],
  tokenCalls: [] as Record<string, string>[],
  refreshCount: 0,
};

let server: Server;

async function readBody(request: HttpRequest): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

before(async () => {
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake');
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const raw = await readBody(request);
    if (url.pathname === '/oauth/token') {
      const form = Object.fromEntries(new URLSearchParams(raw));
      fake.tokenCalls.push(form);
      if (form.grant_type === 'authorization_code' && form.code !== 'TG-bueno') {
        return send(400, { error: 'invalid_grant', message: 'invalid code' });
      }
      if (form.grant_type === 'refresh_token') fake.refreshCount += 1;
      return send(200, {
        access_token: `APP_USR-acceso-${fake.tokenCalls.length}`,
        refresh_token: `TG-refresco-${fake.tokenCalls.length}`,
        expires_in: 21600,
        user_id: Number(SELLER),
      });
    }
    if (!/^Bearer APP_USR-/.test(request.headers.authorization ?? '')) {
      return send(401, { error: 'invalid_token', message: 'invalid access token' });
    }
    if (url.pathname === '/users/me') return send(200, { id: Number(SELLER), nickname: 'CASASCHETTINI' });
    if (url.pathname.startsWith('/users/')) return send(200, { nickname: `COMPRADOR${url.pathname.split('/')[2]}` });
    if (url.pathname === '/questions/search') {
      const from = url.searchParams.get('from');
      const pending = fake.questions.filter(
        (question) => !fake.answers.some((answer) => answer.question_id === question.id),
      );
      return send(200, {
        questions: from ? pending.filter((question) => String((question.from as { id: number }).id) === from) : pending,
      });
    }
    if (url.pathname.startsWith('/items/')) {
      return send(200, { title: 'Taladro 13mm', price: 45000, currency_id: 'ARS', available_quantity: 3 });
    }
    if (url.pathname === '/answers' && request.method === 'POST') {
      fake.answers.push(JSON.parse(raw));
      return send(200, { status: 'ANSWERED' });
    }
    if (url.pathname === '/messages/unread') {
      return send(200, { results: fake.unreadPacks.map((pack) => ({ resource: `/packs/${pack}/sellers/${SELLER}`, count: 1 })) });
    }
    const packMatch = /^\/messages\/packs\/(\d+)\/sellers\/(\d+)$/.exec(url.pathname);
    if (packMatch && request.method === 'GET') {
      fake.unreadPacks = fake.unreadPacks.filter((pack) => pack !== packMatch[1]);
      return send(200, {
        messages: [
          { id: 'm-vendedor', from: { user_id: Number(SELLER) }, to: { user_id: Number(BUYER_PACK) }, text: 'Gracias por tu compra', message_date: { created: '2026-12-09T10:00:00Z' } },
          { id: 'm-1', from: { user_id: Number(BUYER_PACK) }, to: { user_id: Number(SELLER) }, text: '¿Cuándo me llega?', message_date: { created: '2026-12-09T11:00:00Z' } },
        ],
      });
    }
    if (packMatch && request.method === 'POST') {
      fake.packMessages.push({ path: url.pathname, body: JSON.parse(raw) });
      return send(201, { id: 'nuevo' });
    }
    return send(404, { error: 'not_found', message: url.pathname });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.ML_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  delete process.env.ML_API_URL;
  await closeMercadoLibrePollQueue();
  await new Promise((resolve) => server.close(resolve));
});

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET!, logger: false });
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = `${companyName.replace(/\s+/g, '').toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { companyName, name: 'Admin', email, password: TEST_PASSWORD, acceptedTerms: true },
  });
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { token: res.json<{ token: string }>().token, tenantId: user.tenantId };
}

describe('Mercado Libre (integración con una API simulada)', () => {
  it('conecta, lee preguntas y compras, y responde por el lugar correcto', async () => {
    const app = await buildTestApp();
    try {
      const admin = await registerTenant(app, 'Casa ML');
      const auth = { authorization: `Bearer ${admin.token}` };

      const noHttps = await app.inject({
        method: 'POST',
        url: '/channels/mercadolibre/authorize',
        headers: auth,
        payload: { clientId: '123', clientSecret: 'secreto', redirectUri: 'http://inseguro.com' },
      });
      assert.equal(noHttps.statusCode, 400);

      const authorize = await app.inject({
        method: 'POST',
        url: '/channels/mercadolibre/authorize',
        headers: auth,
        payload: { clientId: '123', clientSecret: 'secreto', redirectUri: 'https://www.google.com/' },
      });
      assert.equal(authorize.statusCode, 200, authorize.body);
      const { channelId, authUrl } = authorize.json<{ channelId: string; authUrl: string }>();
      const state = new URL(authUrl).searchParams.get('state');
      assert.ok(state);

      const wrongState = await app.inject({
        method: 'POST',
        url: '/channels/mercadolibre/connect',
        headers: auth,
        payload: { channelId, code: 'https://www.google.com/?code=TG-bueno&state=otro' },
      });
      assert.equal(wrongState.statusCode, 400);

      const badCode = await app.inject({
        method: 'POST',
        url: '/channels/mercadolibre/connect',
        headers: auth,
        payload: { channelId, code: 'TG-vencido' },
      });
      assert.equal(badCode.statusCode, 400);
      assert.match(badCode.json<{ message: string }>().message, /una sola vez/);

      // Desde la página de vuelta solo llega la dirección: la cuenta se encuentra por el state.
      const connect = await app.inject({
        method: 'POST',
        url: '/channels/mercadolibre/connect',
        headers: auth,
        payload: { code: `https://www.google.com/?code=TG-bueno&state=${state}` },
      });
      assert.equal(connect.statusCode, 200, connect.body);
      const channel = await prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
      assert.equal(channel.status, 'connected');
      assert.equal(channel.name, 'CASASCHETTINI');
      assert.equal(readMlConfig(channel.config).sellerId, SELLER);

      const list = await app.inject({ method: 'GET', url: '/channels', headers: auth });
      assert.equal(list.json<Array<{ account?: string }>>()[0]?.account, 'CASASCHETTINI');

      const details = await app.inject({ method: 'GET', url: `/channels/mercadolibre/${channelId}`, headers: auth });
      assert.equal(details.json<{ hasSecret: boolean }>().hasSecret, true);
      assert.doesNotMatch(details.body, /secreto|APP_USR/);

      // Dos preguntas del mismo comprador y una compra con mensajes nuevos.
      fake.questions = [
        { id: 11, text: '¿Tiene stock?', item_id: 'MLA1', from: { id: Number(BUYER) }, date_created: '2026-12-09T09:00:00Z' },
        { id: 12, text: '¿Hacen factura A?', item_id: 'MLA1', from: { id: Number(BUYER) }, date_created: '2026-12-09T09:05:00Z' },
      ];
      fake.unreadPacks = ['2000001'];
      await pollMercadoLibreChannel({ tenantId: admin.tenantId, channelId });
      await pollMercadoLibreChannel({ tenantId: admin.tenantId, channelId });

      const conversations = await prisma.conversation.findMany({
        where: { tenantId: admin.tenantId },
        include: { contact: true, messages: { orderBy: { createdAt: 'asc' } } },
      });
      assert.equal(conversations.length, 2, 'una por el comprador que preguntó y otra por la compra');
      const questionConv = conversations.find((conversation) => conversation.contact.externalId === BUYER);
      const packConv = conversations.find((conversation) => conversation.contact.externalId === `pack:2000001:${BUYER_PACK}`);
      assert.ok(questionConv && packConv);
      assert.equal(questionConv.messages.length, 2, 'leer dos veces no duplica');
      assert.match(questionConv.messages[0]!.content, /«Taladro 13mm» \(\$ 45\.000 · 3 disponibles\)\n¿Tiene stock\?/);
      assert.equal(questionConv.contact.name, `COMPRADOR${BUYER}`);
      assert.deepEqual(packConv.messages.map((message) => message.content), ['¿Cuándo me llega?']);

      const answer = await app.inject({
        method: 'POST',
        url: `/conversations/${questionConv.id}/messages`,
        headers: auth,
        payload: { content: 'Sí, hay stock y hacemos factura A.' },
      });
      assert.equal(answer.statusCode, 201, answer.body);
      assert.deepEqual(
        fake.answers.map((item) => item.question_id).sort(),
        [11, 12],
        'responde todas las preguntas pendientes de ese comprador',
      );

      const again = await app.inject({
        method: 'POST',
        url: `/conversations/${questionConv.id}/messages`,
        headers: auth,
        payload: { content: '¿Algo más?' },
      });
      assert.equal(again.statusCode, 502, 'sin preguntas pendientes Mercado Libre no deja escribirle');

      const long = 'Te llega mañana entre las 9 y las 18. '.repeat(12).trim();
      const postSale = await app.inject({
        method: 'POST',
        url: `/conversations/${packConv.id}/messages`,
        headers: auth,
        payload: { content: long },
      });
      assert.equal(postSale.statusCode, 201, postSale.body);
      assert.ok(fake.packMessages.length > 1, 'parte el mensaje largo');
      assert.ok(fake.packMessages.every((message) => message.body.text.length <= 350));
      assert.equal(fake.packMessages[0]!.path, `/messages/packs/2000001/sellers/${SELLER}`);
      assert.equal(fake.packMessages[0]!.body.to.user_id, Number(BUYER_PACK));

      // Permiso por vencer: se renueva y se guarda el refresh token nuevo.
      const stored = readMlConfig((await prisma.channel.findUniqueOrThrow({ where: { id: channelId } })).config);
      await prisma.channel.update({
        where: { id: channelId },
        data: { config: { ...(channel.config as object), expiresAt: Date.now() + 60_000 } },
      });
      const session = await mlSession(admin.tenantId, channelId);
      assert.equal(fake.refreshCount, 1);
      const renewed = readMlConfig((await prisma.channel.findUniqueOrThrow({ where: { id: channelId } })).config);
      assert.notEqual(renewed.refreshToken, stored.refreshToken);
      assert.equal(session.token, renewed.accessToken);

      const disconnect = await app.inject({
        method: 'POST',
        url: '/channels/mercadolibre/disconnect',
        headers: auth,
        payload: { channelId },
      });
      assert.equal(disconnect.statusCode, 200, disconnect.body);
      const after = readMlConfig((await prisma.channel.findUniqueOrThrow({ where: { id: channelId } })).config);
      assert.equal(after.accessToken, undefined, 'al desconectar se borran los permisos');
      assert.equal(after.clientId, '123');
    } finally {
      await app.close();
    }
  });
});
