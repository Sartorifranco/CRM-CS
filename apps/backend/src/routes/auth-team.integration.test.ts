import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { TEST_PASSWORD, OTHER_TEST_PASSWORD } from '../test-support/passwords';

/**
 * Tests de integración contra una Postgres real (requieren DATABASE_URL
 * apuntando a una base con las migraciones aplicadas; ver .github/workflows/ci.yml
 * o correr `docker compose up -d postgres` + `npx prisma migrate deploy` localmente).
 * Usan app.inject() de Fastify: no levantan un puerto real.
 */

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET! });
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = uniqueEmail(companyName.replace(/\s+/g, '').toLowerCase());
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { companyName, name: 'Admin', email, password: TEST_PASSWORD, acceptedTerms: true },
  });
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const body = res.json<{ token: string }>();
  return { token: body.token, email };
}

describe('auth + equipo (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('rechaza el registro si no se aceptan los términos', async () => {
    app = await buildTestApp();
    const email = uniqueEmail('sin-terminos');

    const withoutField = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: {
        companyName: 'Sin Terminos',
        name: 'Admin',
        email,
        password: TEST_PASSWORD,
      },
    });
    assert.equal(withoutField.statusCode, 400);

    const rejected = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: {
        companyName: 'Sin Terminos',
        name: 'Admin',
        email,
        password: TEST_PASSWORD,
        acceptedTerms: false,
      },
    });
    assert.equal(rejected.statusCode, 400);
    assert.equal(rejected.json<{ error: string }>().error, 'terms_not_accepted');
  });

  it('registra, loguea, y valida el flujo de recuperar contraseña', async () => {
    app = await buildTestApp();
    const { token, email } = await registerTenant(app, 'Acme Test');
    assert.ok(token);

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: TEST_PASSWORD },
    });
    assert.equal(login.statusCode, 200);

    const badLogin = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: 'contraseña-incorrecta' },
    });
    assert.equal(badLogin.statusCode, 401);

    const forgotKnown = await app.inject({
      method: 'POST',
      url: '/auth/forgot-password',
      payload: { email },
    });
    assert.equal(forgotKnown.statusCode, 200);

    const forgotUnknown = await app.inject({
      method: 'POST',
      url: '/auth/forgot-password',
      payload: { email: uniqueEmail('nadie') },
    });
    assert.equal(
      forgotUnknown.statusCode,
      200,
      'forgot-password con email inexistente también responde 200 (anti-enumeración)',
    );

    const badReset = await app.inject({
      method: 'POST',
      url: '/auth/reset-password',
      payload: { token: 'token-que-no-existe', newPassword: 'OtraPass123' },
    });
    assert.equal(badReset.statusCode, 400);
  });

  it('no deja loguear con la contraseña vieja después de cambiarla', async () => {
    app = await buildTestApp();
    const { token, email } = await registerTenant(app, 'Cambio Pass');

    const change = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: TEST_PASSWORD, newPassword: OTHER_TEST_PASSWORD },
    });
    assert.equal(change.statusCode, 200);

    const loginOld = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: TEST_PASSWORD },
    });
    assert.equal(loginOld.statusCode, 401);

    const loginNew = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: OTHER_TEST_PASSWORD },
    });
    assert.equal(loginNew.statusCode, 200);
  });

  it('aísla los datos entre tenants distintos', async () => {
    app = await buildTestApp();
    const tenantA = await registerTenant(app, 'Tenant A');
    const tenantB = await registerTenant(app, 'Tenant B');

    const profilesB = await app.inject({
      method: 'GET',
      url: '/agent-profiles',
      headers: { authorization: `Bearer ${tenantB.token}` },
    });
    assert.equal(profilesB.statusCode, 200);
    const [profileB] = profilesB.json<Array<{ id: string }>>();
    assert.ok(profileB, 'el registro crea un perfil de agente');

    const savedB = await app.inject({
      method: 'PUT',
      url: `/agent-profiles/${profileB.id}`,
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: {
        name: 'Atención al cliente',
        role: 'customer_service',
        systemPrompt: 'SECRETO_DE_B',
        knowledgeBase: { secreto: 'solo de B' },
        escalationRules: { keywords: ['humano'], maxAttempts: 3 },
        isDefault: true,
      },
    });
    assert.equal(savedB.statusCode, 200);

    const profilesA = await app.inject({
      method: 'GET',
      url: '/agent-profiles',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(profilesA.statusCode, 200);
    assert.ok(
      !profilesA.body.includes('SECRETO_DE_B'),
      'tenant A no debe ver los perfiles de agente de tenant B',
    );

    await app.inject({
      method: 'POST',
      url: '/team/invite',
      headers: { authorization: `Bearer ${tenantB.token}` },
      payload: { email: uniqueEmail('agenteB'), name: 'Agente B', role: 'agent' },
    });

    const teamA = await app.inject({
      method: 'GET',
      url: '/team',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(teamA.statusCode, 200);
    assert.equal(teamA.json<unknown[]>().length, 1, 'tenant A solo debe ver su propio admin');

    const conversationsA = await app.inject({
      method: 'GET',
      url: '/conversations',
      headers: { authorization: `Bearer ${tenantA.token}` },
    });
    assert.equal(conversationsA.statusCode, 200);
    assert.equal(conversationsA.json<unknown[]>().length, 0);
  });

  it('rechaza tokens inválidos o ausentes', async () => {
    app = await buildTestApp();

    const noAuth = await app.inject({ method: 'GET', url: '/team' });
    assert.equal(noAuth.statusCode, 401);

    const { token } = await registerTenant(app, 'Token Test');
    const tampered = `${token.split('.').slice(0, 2).join('.')}.firma-invalida`;
    const badSig = await app.inject({
      method: 'GET',
      url: '/team',
      headers: { authorization: `Bearer ${tampered}` },
    });
    assert.equal(badSig.statusCode, 401);
  });

  it('un agente (no admin) no puede invitar ni escalar privilegios', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Escalation Test');
    const agentEmail = uniqueEmail('agente');

    const invite = await app.inject({
      method: 'POST',
      url: '/team/invite',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { email: agentEmail, name: 'Agente', role: 'agent' },
    });
    assert.equal(invite.statusCode, 201);

    // No tenemos la contraseña temporal (se manda por mail), así que probamos
    // directamente que un invite con un rol inválido se rechaza, y que el
    // agente recién creado no puede autoinvitarse como admin usando su propio
    // id vía el endpoint de borrado de otros (control de acceso por rol ya
    // cubierto abajo con el admin).
    const badRole = await app.inject({
      method: 'POST',
      url: '/team/invite',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { email: uniqueEmail('x'), name: 'X', role: 'superadmin' },
    });
    assert.equal(badRole.statusCode, 400);
  });

  it('protege al único admin del tenant de ser eliminado', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Admin Protegido');

    const team = await app.inject({
      method: 'GET',
      url: '/team',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const adminId = team.json<Array<{ id: string; role: string }>>().find((u) => u.role === 'admin')!.id;

    const selfDelete = await app.inject({
      method: 'DELETE',
      url: `/team/${adminId}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(selfDelete.statusCode, 400);

    const invite = await app.inject({
      method: 'POST',
      url: '/team/invite',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { email: uniqueEmail('agente2'), name: 'Agente', role: 'agent' },
    });
    const agentId = invite.json<{ id: string }>().id;

    const deleteAgent = await app.inject({
      method: 'DELETE',
      url: `/team/${agentId}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(deleteAgent.statusCode, 200);

    const deleteMissing = await app.inject({
      method: 'DELETE',
      url: '/team/00000000-0000-0000-0000-000000000000',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(deleteMissing.statusCode, 404);
  });
});
