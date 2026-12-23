import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { TEST_PASSWORD } from '../test-support/passwords';

/**
 * Tests de integración contra Postgres + Redis reales (requieren DATABASE_URL
 * y REDIS_URL; ver .github/workflows/ci.yml o docker compose localmente).
 */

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
  return { token: body.token, email, tenantId: user.tenantId };
}

const closedPortPayload = {
  imapHost: '127.0.0.1',
  imapPort: 1,
  smtpHost: '127.0.0.1',
  smtpPort: 1,
  user: 'probar@ejemplo.com',
  password: 'no-es-una-clave-real',
};

describe('POST /channels/email/test (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('host/puerto cerrados responde 400 imap_connection_failed sin crear canal', { timeout: 20_000 }, async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Email Test Cerrado');

    const started = Date.now();
    const res = await app.inject({
      method: 'POST',
      url: '/channels/email/test',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: closedPortPayload,
    });
    const elapsedMs = Date.now() - started;

    assert.equal(res.statusCode, 400, `respuesta inesperada: ${res.body}`);
    assert.equal(res.json<{ error: string }>().error, 'imap_connection_failed');
    assert.ok(elapsedMs < 15_000, `tardó demasiado: ${elapsedMs} ms`);

    const channels = await prisma.channel.count({
      where: { tenantId: admin.tenantId, type: 'email' },
    });
    assert.equal(channels, 0);
  });

  it('body con campo extra responde 400', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Email Test Extra');

    const res = await app.inject({
      method: 'POST',
      url: '/channels/email/test',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { ...closedPortPayload, channelId: 'no-debe-aceptarse' },
    });
    assert.equal(res.statusCode, 400);
  });

  it('sin token responde 401', async () => {
    app = await buildTestApp();

    const res = await app.inject({
      method: 'POST',
      url: '/channels/email/test',
      payload: closedPortPayload,
    });
    assert.equal(res.statusCode, 401);
  });
});
