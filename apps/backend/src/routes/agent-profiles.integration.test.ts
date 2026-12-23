import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { GenerateReplyOptions, ModelRequest } from '../ai/AIEngineService';
import { prisma } from '../db/prisma';
import { handleIncomingMessage } from '../channels/message-router';
import { getAiReplyQueue } from '../queues/ai-reply';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

after(async () => {
  await getAiReplyQueue().close();
});

async function buildTestApp(complete?: GenerateReplyOptions['complete']): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({
    jwtSecret: process.env.JWT_SECRET!,
    logger: false,
    ...(complete ? { aiComplete: complete } : {}),
  });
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

interface ProfileItem {
  id: string;
  name: string;
  role: string;
  isDefault: boolean;
  systemPrompt: string;
  autonomyLevel: string;
  actionsEnabled: boolean;
  enabledBuiltInActions: string[];
  assistantSettings?: Record<string, unknown>;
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

async function listProfiles(app: FastifyInstance, token: string): Promise<ProfileItem[]> {
  const res = await app.inject({
    method: 'GET',
    url: '/agent-profiles',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<ProfileItem[]>();
}

function profilePayload(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Posventa',
    role: 'post_sale',
    systemPrompt: 'Ayudás con reclamos.',
    knowledgeBase: { cambios: '30 días' },
    escalationRules: { keywords: ['humano'], maxAttempts: 2 },
    ...overrides,
  };
}

/** Mismo armado de canal y contacto que los tests de conversaciones. */
async function createConversation(tenantId: string) {
  const channel = await prisma.channel.create({
    data: { tenantId, type: 'whatsapp', status: 'connected', config: {} },
  });
  const contact = await prisma.contact.create({
    data: { tenantId, channelId: channel.id, externalId: unique('549351'), name: 'Contacto Test' },
  });
  return prisma.conversation.create({
    data: { tenantId, channelId: channel.id, contactId: contact.id, status: 'bot' },
  });
}

describe('perfiles de agente (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('al registrar un tenant crea un perfil predeterminado', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Perfil Default');
    const profiles = await listProfiles(app, admin.token);

    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].name, 'Asistente de atención');
    assert.equal(profiles[0].role, 'customer_service');
    assert.equal(profiles[0].isDefault, true);
    assert.equal(profiles[0].systemPrompt, '');
    assert.equal(profiles[0].autonomyLevel, 'auto_resolve');
    assert.deepEqual(profiles[0].assistantSettings, {
      tono: 'cercano',
      trato: 'vos',
      derivarCuando: ['reclamo', 'pide_persona', 'no_sabe'],
    });
  });

  it('marcar un segundo perfil como default le saca el default al anterior', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Cambio Default');
    const [original] = await listProfiles(app, admin.token);

    const created = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: profilePayload(),
    });
    assert.equal(created.statusCode, 201, created.body);
    const second = created.json<ProfileItem>();
    assert.equal(second.isDefault, false);

    const marked = await app.inject({
      method: 'PUT',
      url: `/agent-profiles/${second.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: profilePayload({ name: 'Posventa', isDefault: true }),
    });
    assert.equal(marked.statusCode, 200, marked.body);
    assert.equal(marked.json<ProfileItem>().isDefault, true);

    const profiles = await listProfiles(app, admin.token);
    const previous = profiles.find((profile) => profile.id === original.id);
    const current = profiles.find((profile) => profile.id === second.id);
    assert.equal(previous?.isDefault, false);
    assert.equal(current?.isDefault, true);
  });

  it('no deja borrar el único perfil ni el perfil default', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Borrado Perfil');
    const [only] = await listProfiles(app, admin.token);

    const deleteOnly = await app.inject({
      method: 'DELETE',
      url: `/agent-profiles/${only.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(deleteOnly.statusCode, 409);
    assert.equal(deleteOnly.json<{ error: string }>().error, 'last_agent_profile');

    const created = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: profilePayload(),
    });
    assert.equal(created.statusCode, 201, created.body);
    const second = created.json<ProfileItem>();

    const deleteDefault = await app.inject({
      method: 'DELETE',
      url: `/agent-profiles/${only.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(deleteDefault.statusCode, 409);
    assert.equal(deleteDefault.json<{ error: string }>().error, 'cannot_delete_default');

    const deleteSecond = await app.inject({
      method: 'DELETE',
      url: `/agent-profiles/${second.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(deleteSecond.statusCode, 200);
    assert.equal((await listProfiles(app, admin.token)).length, 1);
  });

  it('una conversación nueva queda con el perfil default del tenant', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Conv Default');
    const [defaultProfile] = await listProfiles(app, admin.token);
    assert.equal(defaultProfile.isDefault, true);

    const channel = await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    await handleIncomingMessage({
      tenantId: admin.tenantId,
      channelId: channel.id,
      externalContactId: unique('cliente'),
      content: 'hola',
      externalMessageId: unique('msg'),
      receivedAt: new Date(),
    });

    const conversation = await prisma.conversation.findFirstOrThrow({
      where: { tenantId: admin.tenantId, channelId: channel.id },
    });
    assert.equal(conversation.agentProfileId, defaultProfile.id);
  });

  it('reasigna el perfil de una conversación y rechaza el de otro tenant', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Reasignar A');
    const other = await registerTenant(app, 'Reasignar B');
    const [defaultProfile] = await listProfiles(app, admin.token);
    const [foreignProfile] = await listProfiles(app, other.token);

    const created = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: profilePayload({ name: 'Ventas' }),
    });
    assert.equal(created.statusCode, 201, created.body);
    const sales = created.json<ProfileItem>();

    const conversation = await createConversation(admin.tenantId);
    const assigned = await app.inject({
      method: 'PUT',
      url: `/conversations/${conversation.id}/agent-profile`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { agentProfileId: sales.id },
    });
    assert.equal(assigned.statusCode, 200, assigned.body);
    assert.equal(assigned.json<{ agentProfile: { id: string } }>().agentProfile.id, sales.id);

    const stored = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(stored.agentProfileId, sales.id);
    assert.notEqual(stored.agentProfileId, defaultProfile.id);

    const rejected = await app.inject({
      method: 'PUT',
      url: `/conversations/${conversation.id}/agent-profile`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { agentProfileId: foreignProfile.id },
    });
    assert.equal(rejected.statusCode, 404);
    assert.equal(rejected.json<{ error: string }>().error, 'agent_profile_not_found');

    const unchanged = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    assert.equal(unchanged.agentProfileId, sales.id);
  });

  it('guarda el nivel de autonomía al crear y al editar un perfil', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Autonomia Perfil');

    const created = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: profilePayload({ autonomyLevel: 'requires_approval' }),
    });
    assert.equal(created.statusCode, 201, created.body);
    const profile = created.json<ProfileItem>();
    assert.equal(profile.autonomyLevel, 'requires_approval');

    const omitted = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: profilePayload({ name: 'Sin nivel' }),
    });
    assert.equal(omitted.statusCode, 201, omitted.body);
    assert.equal(omitted.json<ProfileItem>().autonomyLevel, 'auto_resolve');

    const updated = await app.inject({
      method: 'PUT',
      url: `/agent-profiles/${profile.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: profilePayload({ autonomyLevel: 'always_escalate', isDefault: false }),
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json<ProfileItem>().autonomyLevel, 'always_escalate');

    const listed = await listProfiles(app, admin.token);
    assert.equal(listed.find((item) => item.id === profile.id)?.autonomyLevel, 'always_escalate');
  });

  it('solo acepta acciones de IA en perfiles auto_resolve', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Acciones Perfil');
    const auth = { authorization: `Bearer ${admin.token}` };

    const [defaultProfile] = await listProfiles(app, admin.token);
    assert.equal(defaultProfile.actionsEnabled, false);
    assert.deepEqual(defaultProfile.enabledBuiltInActions, []);

    const created = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: auth,
      payload: profilePayload({
        actionsEnabled: true,
        enabledBuiltInActions: ['schedule_appointment'],
      }),
    });
    assert.equal(created.statusCode, 201, created.body);
    const profile = created.json<ProfileItem>();
    assert.equal(profile.actionsEnabled, true);
    assert.deepEqual(profile.enabledBuiltInActions, ['schedule_appointment']);

    const rejectedCreate = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: auth,
      payload: profilePayload({ name: 'Con aprobación', autonomyLevel: 'requires_approval', actionsEnabled: true }),
    });
    assert.equal(rejectedCreate.statusCode, 400, rejectedCreate.body);
    assert.equal(rejectedCreate.json<{ error: string }>().error, 'actions_require_auto_resolve');

    const rejectedUpdate = await app.inject({
      method: 'PUT',
      url: `/agent-profiles/${profile.id}`,
      headers: auth,
      payload: profilePayload({ autonomyLevel: 'always_escalate', actionsEnabled: true, isDefault: false }),
    });
    assert.equal(rejectedUpdate.statusCode, 400, rejectedUpdate.body);
    assert.match(rejectedUpdate.json<{ message: string }>().message, /auto_resolve/);

    const invalidAction = await app.inject({
      method: 'PUT',
      url: `/agent-profiles/${profile.id}`,
      headers: auth,
      payload: profilePayload({ enabledBuiltInActions: ['borrar_todo'], isDefault: false }),
    });
    assert.equal(invalidAction.statusCode, 400, invalidAction.body);

    // Pasar a un nivel sin autonomía sin tocar las acciones las apaga en vez de dejarlas prendidas.
    const downgraded = await app.inject({
      method: 'PUT',
      url: `/agent-profiles/${profile.id}`,
      headers: auth,
      payload: profilePayload({ autonomyLevel: 'requires_approval', isDefault: false }),
    });
    assert.equal(downgraded.statusCode, 200, downgraded.body);
    assert.equal(downgraded.json<ProfileItem>().actionsEnabled, false);
    assert.equal(downgraded.json<ProfileItem>().autonomyLevel, 'requires_approval');
  });

  it('simular un perfil auto_resolve sin acciones devuelve el texto del modelo', async () => {
    let request: ModelRequest | undefined;
    app = await buildTestApp(async (input) => {
      request = input;
      return 'El horario es de 9 a 18.';
    });
    const admin = await registerTenant(app, 'Simular Texto');
    const auth = { authorization: `Bearer ${admin.token}` };

    const created = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: auth,
      payload: profilePayload({
        name: 'Horarios',
        systemPrompt: 'Respondé el horario de atención.',
        autonomyLevel: 'auto_resolve',
        actionsEnabled: false,
      }),
    });
    assert.equal(created.statusCode, 201, created.body);
    const profile = created.json<ProfileItem>();

    const simulated = await app.inject({
      method: 'POST',
      url: `/agent-profiles/${profile.id}/simulate`,
      headers: auth,
      payload: {
        messages: [
          { sender: 'contact', content: '¿A qué hora abren?' },
          { sender: 'bot', content: '¿Querés el horario de la semana?' },
          { sender: 'contact', content: 'Sí, por favor.' },
        ],
      },
    });
    assert.equal(simulated.statusCode, 200, simulated.body);
    assert.deepEqual(simulated.json(), { reply: 'El horario es de 9 a 18.' });
    assert.ok(request);
    assert.deepEqual(request.tools?.map((tool) => tool.name), ['derivar_a_persona']);
    assert.match(request.system, /Respondé el horario de atención/);
    assert.match(request.system, /por el chat de la web/);
    assert.match(request.system, /Simulación/);
    assert.deepEqual(request.messages, [
      { role: 'user', content: '¿A qué hora abren?' },
      { role: 'assistant', content: '¿Querés el horario de la semana?' },
      { role: 'user', content: 'Sí, por favor.' },
    ]);
  });

  it('simular con acciones no crea turnos ni llama a Mercado Pago', async () => {
    const requests: ModelRequest[] = [];
    app = await buildTestApp(async (input) => {
      requests.push(input);
      if (requests.length === 1) {
        return {
          stopReason: 'tool_use' as const,
          content: [
            {
              type: 'tool_use' as const,
              id: 'toolu_turno',
              name: 'schedule_appointment',
              input: { title: 'Consulta', scheduled_at: '2099-01-01T15:00:00.000Z' },
            },
          ],
        };
      }
      if (requests.length === 2) {
        return {
          stopReason: 'tool_use' as const,
          content: [
            {
              type: 'tool_use' as const,
              id: 'toolu_pago',
              name: 'create_payment_link',
              input: { description: 'Seña', amount: 1500 },
            },
          ],
        };
      }
      return { stopReason: 'end_turn' as const, content: [{ type: 'text' as const, text: 'Quedó anotado en la simulación.' }] };
    });
    const admin = await registerTenant(app, 'Simular Acciones');
    const auth = { authorization: `Bearer ${admin.token}` };

    await prisma.paymentIntegration.create({
      data: { tenantId: admin.tenantId, accessToken: 'TEST-token-que-no-debe-usarse' },
    });
    await prisma.customAction.create({
      data: {
        tenantId: admin.tenantId,
        name: 'consultar_stock',
        description: 'Consulta el stock de un producto.',
        url: 'https://erp.ejemplo.com/api/stock',
        paramsSchema: { type: 'object', properties: { sku: { type: 'string' } } },
      },
    });

    const created = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: auth,
      payload: profilePayload({
        name: 'Con acciones',
        systemPrompt: 'Podés agendar y cobrar.',
        actionsEnabled: true,
        enabledBuiltInActions: ['schedule_appointment', 'create_payment_link'],
      }),
    });
    assert.equal(created.statusCode, 201, created.body);
    const profile = created.json<ProfileItem>();

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('la simulación no tiene que hacer fetch');
    };
    try {
      const simulated = await app.inject({
        method: 'POST',
        url: `/agent-profiles/${profile.id}/simulate`,
        headers: auth,
        payload: { messages: [{ sender: 'contact', content: 'Quiero un turno y pagar la seña.' }] },
      });
      assert.equal(simulated.statusCode, 200, simulated.body);
      assert.deepEqual(simulated.json(), { reply: 'Quedó anotado en la simulación.' });
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(fetchCalls, 0);
    const appointments = await prisma.appointment.findMany({ where: { tenantId: admin.tenantId } });
    assert.equal(appointments.length, 0);
    const audits = await prisma.auditLog.findMany({
      where: { tenantId: admin.tenantId, action: { startsWith: 'ai_action' } },
    });
    assert.equal(audits.length, 0);

    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests[0].tools?.map((tool) => tool.name),
      ['derivar_a_persona', 'schedule_appointment', 'create_payment_link', 'consultar_stock'],
    );
    const toolResults = requests[2].messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.flatMap((block) => (block.type === 'tool_result' ? [block.content] : []))
        : [],
    );
    assert.equal(toolResults.length, 2);
    for (const content of toolResults) {
      const parsed = JSON.parse(content) as { ok?: boolean; simulated?: boolean; note?: string };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.simulated, true);
      assert.match(parsed.note ?? '', /no se ejecutó ninguna acción real/);
    }
  });

  it('GET/PUT /business-info: admin sí, integrante 403, otro tenant aislado', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Negocio A');
    const other = await registerTenant(app, 'Negocio B');
    const agent = await addAgent(app, admin.tenantId, 'Integrante');

    const initial = await app.inject({
      method: 'GET',
      url: '/business-info',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.deepEqual(initial.json(), { businessInfo: {} });

    const agentGet = await app.inject({
      method: 'GET',
      url: '/business-info',
      headers: { authorization: `Bearer ${agent.token}` },
    });
    assert.equal(agentGet.statusCode, 200, agentGet.body);

    const agentPut = await app.inject({
      method: 'PUT',
      url: '/business-info',
      headers: { authorization: `Bearer ${agent.token}` },
      payload: { businessInfo: { rubro: 'No debería' } },
    });
    assert.equal(agentPut.statusCode, 403);
    assert.equal(agentPut.json<{ error: string }>().error, 'forbidden');

    const saved = await app.inject({
      method: 'PUT',
      url: '/business-info',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: {
        businessInfo: {
          rubro: 'Peluquería',
          descripcion: 'Cortes',
          horarios: '9 a 18',
        },
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json<{ businessInfo: Record<string, string> }>().businessInfo, {
      rubro: 'Peluquería',
      descripcion: 'Cortes',
      horarios: '9 a 18',
    });

    const audit = await prisma.auditLog.findFirst({
      where: { tenantId: admin.tenantId, action: 'business_info.updated' },
    });
    assert.ok(audit);
    assert.equal(audit.actorUserId, admin.userId);

    const invalid = await app.inject({
      method: 'PUT',
      url: '/business-info',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { businessInfo: { rubro: 'x'.repeat(2001) } },
    });
    assert.equal(invalid.statusCode, 400);

    const otherGet = await app.inject({
      method: 'GET',
      url: '/business-info',
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert.equal(otherGet.statusCode, 200, otherGet.body);
    assert.deepEqual(otherGet.json(), { businessInfo: {} });
  });

  it('alta y edición aceptan assistantSettings válido e inválido', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Settings Asistente');
    const auth = { authorization: `Bearer ${admin.token}` };

    const created = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: auth,
      payload: profilePayload({
        name: 'Con settings',
        systemPrompt: undefined,
        assistantSettings: {
          nombreAsistente: 'Nora',
          tono: 'formal',
          trato: 'usted',
          derivarCuando: ['reclamo', 'datos_sensibles'],
          derivarOtros: 'Si pide gerente',
        },
      }),
    });
    assert.equal(created.statusCode, 201, created.body);
    const profile = created.json<ProfileItem>();
    assert.equal(profile.systemPrompt, '');
    assert.deepEqual(profile.assistantSettings, {
      nombreAsistente: 'Nora',
      tono: 'formal',
      trato: 'usted',
      derivarCuando: ['reclamo', 'datos_sensibles'],
      derivarOtros: 'Si pide gerente',
    });

    const updated = await app.inject({
      method: 'PUT',
      url: `/agent-profiles/${profile.id}`,
      headers: auth,
      payload: profilePayload({
        name: 'Con settings',
        isDefault: false,
        assistantSettings: { tono: 'cercano', trato: 'vos' },
      }),
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.deepEqual(updated.json<ProfileItem>().assistantSettings, {
      tono: 'cercano',
      trato: 'vos',
    });

    const badTono = await app.inject({
      method: 'POST',
      url: '/agent-profiles',
      headers: auth,
      payload: profilePayload({
        name: 'Malo',
        assistantSettings: { tono: 'relajado' },
      }),
    });
    assert.equal(badTono.statusCode, 400);

    const badDerivar = await app.inject({
      method: 'PUT',
      url: `/agent-profiles/${profile.id}`,
      headers: auth,
      payload: profilePayload({
        isDefault: false,
        assistantSettings: { derivarCuando: ['algo_inventado'] },
      }),
    });
    assert.equal(badDerivar.statusCode, 400);
  });

  it('solo un admin puede simular un perfil', async () => {
    let called = false;
    app = await buildTestApp(async () => {
      called = true;
      return 'no debería llamarse';
    });
    const admin = await registerTenant(app, 'Simular Rol');
    const agent = await addAgent(app, admin.tenantId, 'Agente');
    const [profile] = await listProfiles(app, admin.token);

    const rejected = await app.inject({
      method: 'POST',
      url: `/agent-profiles/${profile.id}/simulate`,
      headers: { authorization: `Bearer ${agent.token}` },
      payload: { messages: [{ sender: 'contact', content: 'hola' }] },
    });
    assert.equal(rejected.statusCode, 403, rejected.body);
    assert.equal(rejected.json<{ error: string }>().error, 'forbidden');
    assert.equal(called, false);
  });

  it('simular un perfil de otro tenant responde 404', async () => {
    let called = false;
    app = await buildTestApp(async () => {
      called = true;
      return 'no debería llamarse';
    });
    const admin = await registerTenant(app, 'Simular Tenant A');
    const other = await registerTenant(app, 'Simular Tenant B');
    const [foreign] = await listProfiles(app, other.token);

    const rejected = await app.inject({
      method: 'POST',
      url: `/agent-profiles/${foreign.id}/simulate`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { messages: [{ sender: 'contact', content: 'hola' }] },
    });
    assert.equal(rejected.statusCode, 404, rejected.body);
    assert.equal(rejected.json<{ error: string }>().error, 'agent_profile_not_found');
    assert.equal(called, false);
  });
});