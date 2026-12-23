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

async function addAgent(app: FastifyInstance, tenantId: string, name: string) {
  const email = `${unique(name.replace(/\s+/g, '').toLowerCase())}@example.com`;
  const user = await prisma.user.create({
    data: { tenantId, email, name, role: 'agent', passwordHash: 'no-se-usa-en-el-test' },
  });
  const res = await app.inject({
    method: 'POST',
    url: '/auth/dev-token',
    payload: { tenantId, userId: user.id },
  });
  assert.equal(res.statusCode, 200, `dev-token falló: ${res.body}`);
  const body = res.json<{ token: string }>();
  return { token: body.token, userId: user.id, name };
}

async function createContact(tenantId: string, name: string) {
  const channel = await prisma.channel.create({
    data: { tenantId, type: 'whatsapp', status: 'connected', config: {} },
  });
  return prisma.contact.create({
    data: { tenantId, channelId: channel.id, externalId: unique('549351'), name },
  });
}

interface DealResponse {
  id: string;
  title: string;
  value: number;
  stage: string;
  notes: string;
  closedAt: string | null;
  conversationId: string | null;
  assignedUserId: string | null;
  contact: { id: string; name: string; externalId: string };
  assignedUser: { id: string; name: string } | null;
}

describe('negocios: pipeline por tenant (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('crea un negocio y lo lista con el contacto', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Deals Crear');
    const contact = await createContact(admin.tenantId, 'Ana Pérez');
    const conversation = await prisma.conversation.create({
      data: {
        tenantId: admin.tenantId,
        channelId: contact.channelId!,
        contactId: contact.id,
        status: 'human',
      },
    });

    const create = await app.inject({
      method: 'POST',
      url: '/deals',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        contactId: contact.id,
        conversationId: conversation.id,
        title: 'Rediseño web',
        value: 150000,
        notes: 'Pidió propuesta',
      },
    });
    assert.equal(create.statusCode, 201, create.body);
    const created = create.json<DealResponse>();
    assert.equal(created.title, 'Rediseño web');
    assert.equal(created.value, 150000);
    assert.equal(created.stage, 'new');
    assert.equal(created.closedAt, null);
    assert.equal(created.conversationId, conversation.id);
    assert.equal(created.contact.id, contact.id);
    assert.equal(created.contact.name, 'Ana Pérez');
    assert.equal(created.contact.externalId, contact.externalId);
    assert.equal(created.assignedUser, null);

    const list = await app.inject({
      method: 'GET',
      url: '/deals',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    const deals = list.json<DealResponse[]>();
    assert.ok(deals.some((deal) => deal.id === created.id && deal.contact.name === 'Ana Pérez'));

    const detail = await app.inject({
      method: 'GET',
      url: `/deals/${created.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json<DealResponse>().notes, 'Pidió propuesta');
  });

  it('filtra por stage', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Deals Stage');
    const contact = await createContact(admin.tenantId, 'Contacto Stage');

    const prospect = await app.inject({
      method: 'POST',
      url: '/deals',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { contactId: contact.id, title: 'Prospecto', value: 0 },
    });
    const proposal = await app.inject({
      method: 'POST',
      url: '/deals',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { contactId: contact.id, title: 'Propuesta', value: 5000, stage: 'proposal' },
    });
    assert.equal(prospect.statusCode, 201, prospect.body);
    assert.equal(proposal.statusCode, 201, proposal.body);
    const prospectId = prospect.json<DealResponse>().id;
    const proposalId = proposal.json<DealResponse>().id;

    const filtered = await app.inject({
      method: 'GET',
      url: '/deals?stage=proposal',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(filtered.statusCode, 200, filtered.body);
    const deals = filtered.json<DealResponse[]>();
    assert.ok(deals.some((deal) => deal.id === proposalId));
    assert.ok(!deals.some((deal) => deal.id === prospectId));
  });

  it('assignedToMe=true solo devuelve los negocios del usuario que pregunta', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Deals Asignado');
    const other = await addAgent(app, admin.tenantId, 'Agente Dos');
    const contact = await createContact(admin.tenantId, 'Contacto Asignado');

    async function createDeal(title: string): Promise<string> {
      const res = await app!.inject({
        method: 'POST',
        url: '/deals',
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { contactId: contact.id, title, value: 100 },
      });
      assert.equal(res.statusCode, 201, res.body);
      return res.json<DealResponse>().id;
    }

    const mineId = await createDeal('Mío');
    const theirsId = await createDeal('Ajeno');
    const unassignedId = await createDeal('Sin dueño');

    const assignMine = await app.inject({
      method: 'PUT',
      url: `/deals/${mineId}`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { assignedUserId: admin.userId },
    });
    assert.equal(assignMine.statusCode, 200, assignMine.body);
    assert.equal(assignMine.json<DealResponse>().assignedUser?.name, 'Admin');

    const assignTheirs = await app.inject({
      method: 'PUT',
      url: `/deals/${theirsId}`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { assignedUserId: other.userId },
    });
    assert.equal(assignTheirs.statusCode, 200, assignTheirs.body);
    assert.equal(assignTheirs.json<DealResponse>().assignedUser?.name, other.name);

    const res = await app.inject({
      method: 'GET',
      url: '/deals?assignedToMe=true',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(res.statusCode, 200, res.body);
    const deals = res.json<DealResponse[]>();
    assert.ok(deals.some((deal) => deal.id === mineId));
    assert.ok(!deals.some((deal) => deal.id === theirsId));
    assert.ok(!deals.some((deal) => deal.id === unassignedId));
  });

  it('mover a won setea closedAt y reabrir a new lo limpia', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Deals Cierre');
    const contact = await createContact(admin.tenantId, 'Contacto Cierre');

    const create = await app.inject({
      method: 'POST',
      url: '/deals',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { contactId: contact.id, title: 'Cierre', value: 9000 },
    });
    assert.equal(create.statusCode, 201, create.body);
    const dealId = create.json<DealResponse>().id;

    const won = await app.inject({
      method: 'PUT',
      url: `/deals/${dealId}`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { stage: 'won' },
    });
    assert.equal(won.statusCode, 200, won.body);
    const wonBody = won.json<DealResponse>();
    assert.equal(wonBody.stage, 'won');
    assert.ok(wonBody.closedAt);
    const closedAt = new Date(wonBody.closedAt!);
    assert.ok(Date.now() - closedAt.getTime() < 60_000);

    const openList = await app.inject({
      method: 'GET',
      url: '/deals',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.ok(!openList.json<DealResponse[]>().some((deal) => deal.id === dealId));

    const wonList = await app.inject({
      method: 'GET',
      url: '/deals?stage=won',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.ok(wonList.json<DealResponse[]>().some((deal) => deal.id === dealId));

    const reopened = await app.inject({
      method: 'PUT',
      url: `/deals/${dealId}`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { stage: 'new' },
    });
    assert.equal(reopened.statusCode, 200, reopened.body);
    const reopenedBody = reopened.json<DealResponse>();
    assert.equal(reopenedBody.stage, 'new');
    assert.equal(reopenedBody.closedAt, null);

    const afterReopen = await app.inject({
      method: 'GET',
      url: '/deals',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.ok(afterReopen.json<DealResponse[]>().some((deal) => deal.id === dealId));
  });

  it('no deja ver, editar ni borrar un negocio de otro tenant', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Deals Tenant A');
    const tenantB = await registerTenant(app, 'Deals Tenant B');
    const contactB = await createContact(tenantB.tenantId, 'Contacto B');
    const conversationB = await prisma.conversation.create({
      data: {
        tenantId: tenantB.tenantId,
        channelId: contactB.channelId!,
        contactId: contactB.id,
        status: 'bot',
      },
    });

    const create = await app.inject({
      method: 'POST',
      url: '/deals',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: { contactId: contactB.id, title: 'Negocio B', value: 10 },
    });
    assert.equal(create.statusCode, 201, create.body);
    const dealId = create.json<DealResponse>().id;

    const headersA = { authorization: `Bearer ${tenantA.token}` };

    const list = await app.inject({ method: 'GET', url: '/deals', headers: headersA });
    assert.equal(list.statusCode, 200, list.body);
    assert.ok(!list.json<DealResponse[]>().some((deal) => deal.id === dealId));

    const contacts = await app.inject({ method: 'GET', url: '/contacts', headers: headersA });
    assert.equal(contacts.statusCode, 200, contacts.body);
    assert.ok(
      !contacts.json<Array<{ id: string }>>().some((contact) => contact.id === contactB.id),
    );

    const detail = await app.inject({ method: 'GET', url: `/deals/${dealId}`, headers: headersA });
    assert.equal(detail.statusCode, 404);
    assert.equal(detail.json<{ error: string }>().error, 'deal_not_found');

    const update = await app.inject({
      method: 'PUT',
      url: `/deals/${dealId}`,
      headers: headersA,
      payload: { title: 'Robado' },
    });
    assert.equal(update.statusCode, 404);

    const remove = await app.inject({
      method: 'DELETE',
      url: `/deals/${dealId}`,
      headers: headersA,
    });
    assert.equal(remove.statusCode, 404);

    const stillThere = await prisma.deal.findUniqueOrThrow({ where: { id: dealId } });
    assert.equal(stillThere.title, 'Negocio B');
    assert.equal(stillThere.tenantId, tenantB.tenantId);

    const contactA = await createContact(tenantA.tenantId, 'Contacto A');
    const foreignConversation = await app.inject({
      method: 'POST',
      url: '/deals',
      headers: headersA,
      payload: {
        contactId: contactA.id,
        conversationId: conversationB.id,
        title: 'Cruce',
        value: 1,
      },
    });
    assert.equal(foreignConversation.statusCode, 404);
    assert.equal(foreignConversation.json<{ error: string }>().error, 'conversation_not_found');
    assert.equal(await prisma.deal.count({ where: { tenantId: tenantA.tenantId, title: 'Cruce' } }), 0);
  });

  it('crear un negocio con un contactId de otro tenant devuelve 404 y no lo crea', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Deals Contacto A');
    const tenantB = await registerTenant(app, 'Deals Contacto B');
    const contactB = await createContact(tenantB.tenantId, 'Ajeno');

    const before = await prisma.deal.count({ where: { contactId: contactB.id } });
    const res = await app.inject({
      method: 'POST',
      url: '/deals',
      headers: { authorization: `Bearer ${tenantA.token}` },
      payload: { contactId: contactB.id, title: 'No debería existir', value: 1 },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json<{ error: string }>().error, 'contact_not_found');
    assert.equal(await prisma.deal.count({ where: { contactId: contactB.id } }), before);
    assert.equal(
      await prisma.deal.count({ where: { tenantId: tenantA.tenantId, title: 'No debería existir' } }),
      0,
    );
  });
});
