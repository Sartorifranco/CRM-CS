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
  return { token: res.json<{ token: string }>().token, userId: user.id };
}

interface ActionItem {
  id: string;
  name: string;
  description: string;
  url: string;
  method: string;
  headerNames: string[];
  paramsSchema: Record<string, unknown>;
}

function actionPayload(overrides: Record<string, unknown> = {}) {
  return {
    name: 'consultar_stock',
    description: 'Consulta el stock de un producto por SKU.',
    url: 'https://erp.ejemplo.com/api/stock',
    method: 'POST',
    headers: { 'X-Api-Key': 'clave-secreta-del-erp' },
    paramsSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
    ...overrides,
  };
}

describe('acciones personalizadas (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('crea, lista, edita y borra una acción sin exponer los valores de los headers', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Acciones CRUD');
    const auth = { authorization: `Bearer ${admin.token}` };

    const created = await app.inject({
      method: 'POST',
      url: '/custom-actions',
      headers: auth,
      payload: actionPayload(),
    });
    assert.equal(created.statusCode, 201, created.body);
    const action = created.json<ActionItem>();
    assert.equal(action.name, 'consultar_stock');
    assert.deepEqual(action.headerNames, ['X-Api-Key']);
    assert.ok(!created.body.includes('clave-secreta-del-erp'));

    const stored = await prisma.customAction.findUniqueOrThrow({ where: { id: action.id } });
    assert.deepEqual(stored.headersJson, { 'X-Api-Key': 'clave-secreta-del-erp' });

    const list = await app.inject({ method: 'GET', url: '/custom-actions', headers: auth });
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(
      list.json<ActionItem[]>().map((item) => item.id),
      [action.id],
    );
    assert.ok(!list.body.includes('clave-secreta-del-erp'));

    // Sin `headers` en el body, los headers guardados se conservan.
    const updated = await app.inject({
      method: 'PUT',
      url: `/custom-actions/${action.id}`,
      headers: auth,
      payload: { description: 'Nueva descripción', method: 'GET' },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json<ActionItem>().description, 'Nueva descripción');
    assert.equal(updated.json<ActionItem>().method, 'GET');
    const afterUpdate = await prisma.customAction.findUniqueOrThrow({ where: { id: action.id } });
    assert.deepEqual(afterUpdate.headersJson, { 'X-Api-Key': 'clave-secreta-del-erp' });

    const replaced = await app.inject({
      method: 'PUT',
      url: `/custom-actions/${action.id}`,
      headers: auth,
      payload: { headers: {} },
    });
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.deepEqual(replaced.json<ActionItem>().headerNames, []);

    const removed = await app.inject({
      method: 'DELETE',
      url: `/custom-actions/${action.id}`,
      headers: auth,
    });
    assert.equal(removed.statusCode, 200, removed.body);
    const empty = await app.inject({ method: 'GET', url: '/custom-actions', headers: auth });
    assert.deepEqual(empty.json<ActionItem[]>(), []);
  });

  it('valida nombre, URL, método y paramsSchema', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Acciones Validacion');
    const auth = { authorization: `Bearer ${admin.token}` };

    const post = (payload: Record<string, unknown>) =>
      app!.inject({ method: 'POST', url: '/custom-actions', headers: auth, payload });

    assert.equal((await post(actionPayload({ name: 'Consultar Stock' }))).statusCode, 400);
    assert.equal((await post(actionPayload({ method: 'TRACE' }))).statusCode, 400);
    assert.equal((await post(actionPayload({ paramsSchema: [] }))).statusCode, 400);

    const reserved = await post(actionPayload({ name: 'schedule_appointment' }));
    assert.equal(reserved.statusCode, 400, reserved.body);
    assert.equal(reserved.json<{ error: string }>().error, 'reserved_name');

    const badUrl = await post(actionPayload({ url: 'ftp://erp.ejemplo.com' }));
    assert.equal(badUrl.statusCode, 400, badUrl.body);
    assert.equal(badUrl.json<{ error: string }>().error, 'invalid_url');

    const internal = await post(actionPayload({ url: 'http://169.254.169.254/latest/meta-data' }));
    assert.equal(internal.statusCode, 400, internal.body);
    assert.equal(internal.json<{ error: string }>().error, 'invalid_url');

    const localhost = await post(actionPayload({ url: 'http://localhost:3000/x' }));
    assert.equal(localhost.statusCode, 400, localhost.body);

    const badSchema = await post(actionPayload({ paramsSchema: { type: 'string' } }));
    assert.equal(badSchema.statusCode, 400, badSchema.body);
    assert.equal(badSchema.json<{ error: string }>().error, 'invalid_params_schema');

    // Sin `type` se normaliza a un objeto.
    const normalized = await post(actionPayload({ paramsSchema: { properties: { sku: { type: 'string' } } } }));
    assert.equal(normalized.statusCode, 201, normalized.body);
    assert.equal(normalized.json<ActionItem>().paramsSchema.type, 'object');

    const duplicated = await post(actionPayload());
    assert.equal(duplicated.statusCode, 409, duplicated.body);
    assert.equal(duplicated.json<{ error: string }>().error, 'name_taken');
  });

  it('solo un admin puede crear, editar o borrar', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Acciones Roles');
    const agent = await addAgent(app, admin.tenantId, 'Agente Acciones');
    const agentAuth = { authorization: `Bearer ${agent.token}` };

    const created = await app.inject({
      method: 'POST',
      url: '/custom-actions',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: actionPayload(),
    });
    const action = created.json<ActionItem>();

    const post = await app.inject({
      method: 'POST',
      url: '/custom-actions',
      headers: agentAuth,
      payload: actionPayload({ name: 'otra' }),
    });
    assert.equal(post.statusCode, 403, post.body);
    const put = await app.inject({
      method: 'PUT',
      url: `/custom-actions/${action.id}`,
      headers: agentAuth,
      payload: { description: 'hack' },
    });
    assert.equal(put.statusCode, 403, put.body);
    const del = await app.inject({
      method: 'DELETE',
      url: `/custom-actions/${action.id}`,
      headers: agentAuth,
    });
    assert.equal(del.statusCode, 403, del.body);

    const list = await app.inject({ method: 'GET', url: '/custom-actions', headers: agentAuth });
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json<ActionItem[]>().length, 1);
  });

  it('no deja ver ni modificar una acción de otro tenant, y el nombre se repite entre tenants', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Acciones Tenant A');
    const tenantB = await registerTenant(app, 'Acciones Tenant B');
    const authA = { authorization: `Bearer ${tenantA.token}` };

    const created = await app.inject({
      method: 'POST',
      url: '/custom-actions',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: actionPayload(),
    });
    assert.equal(created.statusCode, 201, created.body);
    const foreign = created.json<ActionItem>();

    const list = await app.inject({ method: 'GET', url: '/custom-actions', headers: authA });
    assert.deepEqual(list.json<ActionItem[]>(), []);

    const update = await app.inject({
      method: 'PUT',
      url: `/custom-actions/${foreign.id}`,
      headers: authA,
      payload: { description: 'robada' },
    });
    assert.equal(update.statusCode, 404, update.body);
    assert.equal(update.json<{ error: string }>().error, 'custom_action_not_found');

    const remove = await app.inject({
      method: 'DELETE',
      url: `/custom-actions/${foreign.id}`,
      headers: authA,
    });
    assert.equal(remove.statusCode, 404, remove.body);

    const sameName = await app.inject({
      method: 'POST',
      url: '/custom-actions',
      headers: authA,
      payload: actionPayload(),
    });
    assert.equal(sameName.statusCode, 201, sameName.body);

    const unchanged = await prisma.customAction.findUniqueOrThrow({ where: { id: foreign.id } });
    assert.equal(unchanged.description, 'Consulta el stock de un producto por SKU.');
    assert.equal(unchanged.tenantId, tenantB.tenantId);
  });
});
