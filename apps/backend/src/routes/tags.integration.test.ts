import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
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

interface TagItem {
  id: string;
  name: string;
  color: string;
}

interface ConversationItem {
  id: string;
  tags: TagItem[];
}

describe('tags de conversaciones (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('crea un tag, rechaza el nombre duplicado y usa un color por defecto', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Tags Crear');

    const created = await app.inject({
      method: 'POST',
      url: '/tags',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'VIP' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const tag = created.json<TagItem>();
    assert.equal(tag.name, 'VIP');
    assert.equal(tag.color, '#6366f1');

    const duplicate = await app.inject({
      method: 'POST',
      url: '/tags',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'VIP', color: '#ef4444' },
    });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    assert.equal(duplicate.json<{ error: string }>().error, 'tag_already_exists');

    const list = await app.inject({
      method: 'GET',
      url: '/tags',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    const tags = list.json<TagItem[]>();
    assert.equal(tags.length, 1);
    assert.equal(tags[0]?.id, tag.id);
  });

  it('reemplaza el conjunto completo de tags de una conversación', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Tags Asignar');
    const conversation = await createConversation(admin.tenantId);

    const urgent = await app.inject({
      method: 'POST',
      url: '/tags',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Urgente', color: '#b42318' },
    });
    const later = await app.inject({
      method: 'POST',
      url: '/tags',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'Más tarde', color: '#157f3d' },
    });
    assert.equal(urgent.statusCode, 201, urgent.body);
    assert.equal(later.statusCode, 201, later.body);
    const urgentTag = urgent.json<TagItem>();
    const laterTag = later.json<TagItem>();

    const assigned = await app.inject({
      method: 'PUT',
      url: `/conversations/${conversation.id}/tags`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { tagIds: [urgentTag.id, laterTag.id] },
    });
    assert.equal(assigned.statusCode, 200, assigned.body);
    const withBoth = assigned.json<ConversationItem>();
    assert.equal(withBoth.tags.length, 2);
    assert.deepEqual(
      withBoth.tags.map((tag) => tag.name).sort(),
      ['Más tarde', 'Urgente'],
    );

    const replaced = await app.inject({
      method: 'PUT',
      url: `/conversations/${conversation.id}/tags`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { tagIds: [urgentTag.id] },
    });
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.deepEqual(
      replaced.json<ConversationItem>().tags.map((tag) => tag.name),
      ['Urgente'],
    );

    const cleared = await app.inject({
      method: 'PUT',
      url: `/conversations/${conversation.id}/tags`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { tagIds: [] },
    });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepEqual(cleared.json<ConversationItem>().tags, []);
  });

  it('no deja usar ni borrar un tag de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Tags Tenant A');
    const tenantB = await registerTenant(app, 'Tags Tenant B');
    const conversationA = await createConversation(tenantA.tenantId);

    const foreign = await app.inject({
      method: 'POST',
      url: '/tags',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: { name: 'Ajeno' },
    });
    assert.equal(foreign.statusCode, 201, foreign.body);
    const foreignTag = foreign.json<TagItem>();

    const useForeign = await app.inject({
      method: 'PUT',
      url: `/conversations/${conversationA.id}/tags`,
      headers: { authorization: `Bearer ${tenantA.token}` },
      payload: { tagIds: [foreignTag.id] },
    });
    assert.equal(useForeign.statusCode, 404, useForeign.body);
    assert.equal(useForeign.json<{ error: string }>().error, 'tag_not_found');

    const stored = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationA.id },
      select: { tags: { select: { id: true } } },
    });
    assert.deepEqual(stored.tags, []);

    const deleteForeign = await app.inject({
      method: 'DELETE',
      url: `/tags/${foreignTag.id}`,
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(deleteForeign.statusCode, 404, deleteForeign.body);

    const stillThere = await app.inject({
      method: 'GET',
      url: '/tags',
      headers: { authorization: `Bearer ${tenantB.token}` },
    });
    assert.equal(stillThere.statusCode, 200, stillThere.body);
    assert.ok(stillThere.json<TagItem[]>().some((tag) => tag.id === foreignTag.id));

    const ownList = await app.inject({
      method: 'GET',
      url: '/tags',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.deepEqual(ownList.json<TagItem[]>(), []);
  });
});
