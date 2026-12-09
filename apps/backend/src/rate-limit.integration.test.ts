import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('./app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET!, logger: false });
}

function badLogin(app: FastifyInstance, clientIp: string) {
  return app.inject({
    method: 'POST',
    url: '/auth/login',
    // nginx agrega la IP real del cliente en este header.
    headers: { 'x-forwarded-for': clientIp },
    payload: { email: 'nadie@kora-test.local', password: 'incorrecta-123' },
  });
}

describe('límite de pedidos detrás de nginx', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('cuenta por IP real del cliente: un cliente bloqueado no bloquea a otro', async () => {
    app = await buildTestApp();
    let last = await badLogin(app, '203.0.113.10');
    for (let i = 0; i < 10 && last.statusCode !== 429; i += 1) {
      last = await badLogin(app, '203.0.113.10');
    }
    assert.equal(last.statusCode, 429, 'el mismo cliente termina limitado');
    assert.match(last.json<{ message: string }>().message, /Demasiados pedidos seguidos/);

    const other = await badLogin(app, '198.51.100.20');
    assert.notEqual(other.statusCode, 429, 'otro cliente no comparte el límite');
  });

  it('un usuario logueado no comparte el límite con otro usuario de la misma IP', async () => {
    app = await buildTestApp();
    const tokenA = app.jwt.sign({ tenantId: '00000000-0000-0000-0000-00000000000a', userId: 'usuario-a', tokenVersion: 0 });
    const tokenB = app.jwt.sign({ tenantId: '00000000-0000-0000-0000-00000000000b', userId: 'usuario-b', tokenVersion: 0 });
    const call = (token: string) =>
      app!.inject({
        method: 'GET',
        url: '/health',
        headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.30' },
      });
    const first = await call(tokenA);
    const limitA = Number(first.headers['x-ratelimit-limit']);
    assert.equal(limitA, 600, 'los usuarios logueados tienen un límite propio más alto');
    const remainingA = Number(first.headers['x-ratelimit-remaining']);
    const firstB = await call(tokenB);
    assert.equal(Number(firstB.headers['x-ratelimit-remaining']), remainingA, 'B arranca con su propio cupo');
  });
});
