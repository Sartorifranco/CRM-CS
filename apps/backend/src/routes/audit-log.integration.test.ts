import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit, setAuditInsertForTests } from '../lib/audit-log';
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
  return { token: body.token, email, tenantId: user.tenantId, userId: user.id, name: user.name };
}

async function createConversation(tenantId: string) {
  const channel = await prisma.channel.create({
    data: { tenantId, type: 'whatsapp', status: 'connected', config: {} },
  });
  const contact = await prisma.contact.create({
    data: { tenantId, channelId: channel.id, externalId: unique('549351'), name: 'Contacto Test' },
  });
  return prisma.conversation.create({
    data: { tenantId, channelId: channel.id, contactId: contact.id, status: 'human' },
  });
}

async function createDeal(app: FastifyInstance, token: string, tenantId: string) {
  const channel = await prisma.channel.create({
    data: { tenantId, type: 'whatsapp', status: 'connected', config: {} },
  });
  const contact = await prisma.contact.create({
    data: { tenantId, channelId: channel.id, externalId: unique('549351'), name: 'Ana Pérez' },
  });
  const create = await app.inject({
    method: 'POST',
    url: '/deals',
    headers: { authorization: `Bearer ${token}` },
    payload: { contactId: contact.id, title: 'Rediseño web', value: 150000 },
  });
  assert.equal(create.statusCode, 201, create.body);
  return create.json<{ id: string; stage: string }>();
}

interface AuditEntry {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  metadata: { from?: string; to?: string; userId?: string };
  actor: { id: string; name: string } | null;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

describe('historial de auditoría (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    setAuditInsertForTests(null);
    await app?.close();
    app = undefined;
  });

  it('cerrar una conversación registra conversation.closed con el actor', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Audit Cierre');
    const conversation = await createConversation(admin.tenantId);

    const close = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/close`,
      headers: auth(admin.token),
    });
    assert.equal(close.statusCode, 200, close.body);

    const list = await app.inject({
      method: 'GET',
      url: '/audit-log',
      headers: auth(admin.token),
    });
    assert.equal(list.statusCode, 200, list.body);
    const entries = list.json<AuditEntry[]>();
    const closed = entries.find(
      (entry) => entry.action === 'conversation.closed' && entry.entityId === conversation.id,
    );
    assert.ok(closed, `no está el cierre: ${list.body}`);
    assert.equal(closed.entityType, 'conversation');
    assert.deepEqual(closed.actor, { id: admin.userId, name: admin.name });
  });

  it('cambiar la etapa de un negocio registra deal.stage_changed con from y to', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Audit Etapa');
    const deal = await createDeal(app, admin.token, admin.tenantId);

    const update = await app.inject({
      method: 'PUT',
      url: `/deals/${deal.id}`,
      headers: auth(admin.token),
      payload: { stage: 'proposal' },
    });
    assert.equal(update.statusCode, 200, update.body);

    const list = await app.inject({
      method: 'GET',
      url: `/audit-log?entityType=deal&entityId=${deal.id}`,
      headers: auth(admin.token),
    });
    assert.equal(list.statusCode, 200, list.body);
    const entries = list.json<AuditEntry[]>();
    const stageChange = entries.find((entry) => entry.action === 'deal.stage_changed');
    assert.ok(stageChange, `no está el cambio de etapa: ${list.body}`);
    assert.equal(stageChange.metadata.from, 'new');
    assert.equal(stageChange.metadata.to, 'proposal');
    assert.equal(stageChange.actor?.id, admin.userId);
  });

  it('filtrar por entityType y entityId devuelve solo esa entidad', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Audit Filtro');
    const conversation = await createConversation(admin.tenantId);
    const deal = await createDeal(app, admin.token, admin.tenantId);

    const close = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/close`,
      headers: auth(admin.token),
    });
    assert.equal(close.statusCode, 200, close.body);

    const update = await app.inject({
      method: 'PUT',
      url: `/deals/${deal.id}`,
      headers: auth(admin.token),
      payload: { stage: 'won' },
    });
    assert.equal(update.statusCode, 200, update.body);

    const filtered = await app.inject({
      method: 'GET',
      url: `/audit-log?entityType=conversation&entityId=${conversation.id}`,
      headers: auth(admin.token),
    });
    assert.equal(filtered.statusCode, 200, filtered.body);
    const entries = filtered.json<AuditEntry[]>();
    assert.ok(entries.length > 0);
    assert.ok(entries.every((entry) => entry.entityType === 'conversation' && entry.entityId === conversation.id));
    assert.ok(entries.some((entry) => entry.action === 'conversation.closed'));
    assert.equal(
      entries.some((entry) => entry.entityId === deal.id),
      false,
    );
  });

  it('un tenant no ve la auditoría de otro', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Audit Tenant A');
    const other = await registerTenant(app, 'Audit Tenant B');
    const conversation = await createConversation(admin.tenantId);

    const close = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/close`,
      headers: auth(admin.token),
    });
    assert.equal(close.statusCode, 200, close.body);

    const foreign = await app.inject({
      method: 'GET',
      url: '/audit-log',
      headers: auth(other.token),
    });
    assert.equal(foreign.statusCode, 200, foreign.body);
    const entries = foreign.json<AuditEntry[]>();
    assert.equal(
      entries.some((entry) => entry.entityId === conversation.id),
      false,
    );

    const own = await app.inject({
      method: 'GET',
      url: `/audit-log?entityId=${conversation.id}`,
      headers: auth(admin.token),
    });
    assert.equal(own.statusCode, 200, own.body);
    assert.ok(own.json<AuditEntry[]>().some((entry) => entry.action === 'conversation.closed'));
  });

  it('si falla la escritura de auditoría, cerrar la conversación igual responde 200', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Audit Fallo');
    const conversation = await createConversation(admin.tenantId);

    setAuditInsertForTests(async () => {
      throw new Error('auditoría no disponible');
    });

    const close = await app.inject({
      method: 'POST',
      url: `/conversations/${conversation.id}/close`,
      headers: auth(admin.token),
    });
    assert.equal(close.statusCode, 200, close.body);

    const stored = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(stored.status, 'closed');

    const list = await app.inject({
      method: 'GET',
      url: `/audit-log?entityId=${conversation.id}`,
      headers: auth(admin.token),
    });
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(
      list.json<AuditEntry[]>().some((entry) => entry.action === 'conversation.closed'),
      false,
    );
  });

  it('recordAudit atrapa un error de Prisma y no lo propaga', async () => {
    await assert.doesNotReject(() =>
      recordAudit({
        tenantId: '00000000-0000-0000-0000-000000000000',
        action: 'deal.created',
        entityType: 'deal',
        entityId: 'deal-inexistente',
      }),
    );
  });
});
