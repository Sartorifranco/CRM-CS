import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { prisma } from '../db/prisma';
import { setAuditInsertForTests, type RecordAuditParams } from '../lib/audit-log';
import {
  buildTools,
  executeActionDefault,
  parseLocalDateTime,
  type ActionContext,
} from './actions';
import { generateReply, type ModelRequest, type ReplyContext } from './AIEngineService';

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function createTenantWithConversation(): Promise<ActionContext> {
  const tenant = await prisma.tenant.create({ data: { name: unique('Acciones IA'), plan: 'trial' } });
  const channel = await prisma.channel.create({
    data: { tenantId: tenant.id, type: 'whatsapp', status: 'connected', config: {} },
  });
  const contact = await prisma.contact.create({
    data: { tenantId: tenant.id, channelId: channel.id, externalId: unique('549351'), name: 'Ada' },
  });
  const conversation = await prisma.conversation.create({
    data: { tenantId: tenant.id, channelId: channel.id, contactId: contact.id, status: 'bot' },
  });
  return { tenantId: tenant.id, contactId: contact.id, conversationId: conversation.id };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ejecución real de acciones de IA (integración)', () => {
  const audits: RecordAuditParams[] = [];

  beforeEach(() => {
    audits.length = 0;
    setAuditInsertForTests(async (params) => {
      audits.push(params);
    });
  });

  afterEach(() => {
    setAuditInsertForTests(null);
  });

  it('schedule_appointment crea el turno ligado al contacto y la conversación, y audita', async () => {
    const ctx = await createTenantWithConversation();
    const scheduledAt = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();

    const result = await executeActionDefault(
      'schedule_appointment',
      { title: 'Corte de pelo', scheduled_at: scheduledAt },
      ctx,
    );

    assert.equal(result.ok, true);
    const appointment = await prisma.appointment.findUniqueOrThrow({
      where: { id: String(result.appointmentId) },
    });
    assert.equal(appointment.tenantId, ctx.tenantId);
    assert.equal(appointment.contactId, ctx.contactId);
    assert.equal(appointment.conversationId, ctx.conversationId);
    assert.equal(appointment.title, 'Corte de pelo');
    assert.equal(appointment.status, 'scheduled');
    assert.equal(appointment.scheduledAt.toISOString(), scheduledAt);

    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'ai_action.schedule_appointment');
    assert.equal(audits[0].actorUserId, null);
    assert.equal(audits[0].entityType, 'conversation');
    assert.equal(audits[0].entityId, ctx.conversationId);
    assert.equal(audits[0].metadata?.name, 'schedule_appointment');
    assert.equal(audits[0].metadata?.ok, true);
  });

  it('schedule_appointment sin zona horaria asume -03:00 (15:30 local = 18:30Z)', async () => {
    const ctx = await createTenantWithConversation();

    const result = await executeActionDefault(
      'schedule_appointment',
      { title: 'Consulta', scheduled_at: '2099-12-02T15:30:00' },
      ctx,
    );

    assert.equal(result.ok, true);
    const appointment = await prisma.appointment.findUniqueOrThrow({
      where: { id: String(result.appointmentId) },
    });
    assert.equal(appointment.scheduledAt.toISOString(), '2099-12-02T18:30:00.000Z');
  });

  it('parseLocalDateTime respeta la zona explícita y completa la que falta', () => {
    assert.equal(parseLocalDateTime('2099-12-02T15:30:00').toISOString(), '2099-12-02T18:30:00.000Z');
    assert.equal(parseLocalDateTime('2099-12-02T15:30').toISOString(), '2099-12-02T18:30:00.000Z');
    assert.equal(parseLocalDateTime('2099-12-02T15:30:00.500').toISOString(), '2099-12-02T18:30:00.500Z');
    assert.equal(parseLocalDateTime('2099-12-02T15:30:00Z').toISOString(), '2099-12-02T15:30:00.000Z');
    assert.equal(parseLocalDateTime('2099-12-02T15:30:00-03:00').toISOString(), '2099-12-02T18:30:00.000Z');
    assert.equal(parseLocalDateTime('2099-12-02T15:30:00+01:00').toISOString(), '2099-12-02T14:30:00.000Z');
    assert.ok(Number.isNaN(parseLocalDateTime('mañana a la tarde').getTime()));
  });

  it('schedule_appointment rechaza fechas inválidas o pasadas sin crear nada', async () => {
    const ctx = await createTenantWithConversation();

    const invalid = await executeActionDefault(
      'schedule_appointment',
      { title: 'X', scheduled_at: 'mañana a la tarde' },
      ctx,
    );
    const past = await executeActionDefault(
      'schedule_appointment',
      { title: 'X', scheduled_at: '2020-01-01T10:00:00Z' },
      ctx,
    );

    assert.equal(invalid.ok, false);
    assert.equal(past.ok, false);
    assert.equal(await prisma.appointment.count({ where: { tenantId: ctx.tenantId } }), 0);
    assert.equal(audits.every((audit) => audit.metadata?.ok === false), true);
  });

  it('create_payment_link usa el token del tenant y devuelve la URL', async () => {
    const ctx = await createTenantWithConversation();
    await prisma.paymentIntegration.create({
      data: { tenantId: ctx.tenantId, accessToken: 'APP_USR-token-del-tenant' },
    });
    let seen: { url: string; auth: string; body: unknown } | undefined;

    const result = await executeActionDefault(
      'create_payment_link',
      { description: 'Seña del turno', amount: 2500 },
      ctx,
      {
        fetchImpl: async (url, init) => {
          seen = {
            url,
            auth: (init?.headers as Record<string, string>).Authorization,
            body: JSON.parse(String(init?.body)),
          };
          return jsonResponse(201, { init_point: 'https://mp.test/checkout/abc' });
        },
      },
    );

    assert.deepEqual(result, { ok: true, url: 'https://mp.test/checkout/abc' });
    assert.ok(seen);
    assert.equal(seen.url, 'https://api.mercadopago.com/checkout/preferences');
    assert.equal(seen.auth, 'Bearer APP_USR-token-del-tenant');
    assert.deepEqual(seen.body, { items: [{ title: 'Seña del turno', quantity: 1, unit_price: 2500 }] });

    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'ai_action.create_payment_link');
    assert.equal(audits[0].metadata?.ok, true);
    assert.ok(!JSON.stringify(audits[0].metadata).includes('APP_USR'));
  });

  it('create_payment_link devuelve un error claro si no hay token o Mercado Pago falla', async () => {
    const ctx = await createTenantWithConversation();

    const notConfigured = await executeActionDefault(
      'create_payment_link',
      { description: 'Seña', amount: 100 },
      ctx,
      { fetchImpl: async () => assert.fail('no debería llamar a Mercado Pago') },
    );
    assert.equal(notConfigured.ok, false);
    assert.match(String(notConfigured.error), /Mercado Pago/);

    await prisma.paymentIntegration.create({
      data: { tenantId: ctx.tenantId, accessToken: 'APP_USR-vencido' },
    });
    const rejected = await executeActionDefault(
      'create_payment_link',
      { description: 'Seña', amount: 100 },
      ctx,
      { fetchImpl: async () => jsonResponse(401, { message: 'invalid access token' }) },
    );
    assert.equal(rejected.ok, false);
    assert.ok(!String(rejected.error).includes('APP_USR-vencido'));
    assert.equal(audits.at(-1)?.metadata?.ok, false);
  });

  it('call_custom_action hace la llamada HTTP del tenant y devuelve la respuesta', async () => {
    const ctx = await createTenantWithConversation();
    await prisma.customAction.create({
      data: {
        tenantId: ctx.tenantId,
        name: 'consultar_stock',
        description: 'Consulta stock',
        url: 'https://erp.ejemplo.com/api/stock',
        method: 'POST',
        headersJson: { 'X-Api-Key': 'clave-erp' },
        paramsSchema: { type: 'object', properties: { sku: { type: 'string' } } },
      },
    });
    await prisma.customAction.create({
      data: {
        tenantId: ctx.tenantId,
        name: 'estado_pedido',
        description: 'Estado de un pedido',
        url: 'https://erp.ejemplo.com/api/pedidos',
        method: 'GET',
        paramsSchema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init ?? {} });
      return jsonResponse(200, { stock: 7 });
    };

    const post = await executeActionDefault('consultar_stock', { sku: 'A-1' }, ctx, { fetchImpl });
    assert.deepEqual(post, { ok: true, status: 200, data: { stock: 7 } });
    assert.equal(calls[0].url, 'https://erp.ejemplo.com/api/stock');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal((calls[0].init.headers as Record<string, string>)['X-Api-Key'], 'clave-erp');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { sku: 'A-1' });

    const get = await executeActionDefault('estado_pedido', { id: '99' }, ctx, { fetchImpl });
    assert.equal(get.ok, true);
    assert.equal(calls[1].url, 'https://erp.ejemplo.com/api/pedidos?id=99');
    assert.equal(calls[1].init.body, undefined);

    assert.equal(audits.length, 2);
    assert.equal(audits[0].action, 'ai_action.call_custom_action');
    assert.equal(audits[0].metadata?.name, 'consultar_stock');
    assert.deepEqual(audits[0].metadata?.paramKeys, ['sku']);
    assert.ok(!JSON.stringify(audits[0].metadata).includes('clave-erp'));
    assert.ok(!JSON.stringify(audits[0].metadata).includes('A-1'));
  });

  it('call_custom_action no sigue redirecciones y maneja errores de red y acciones de otro tenant', async () => {
    const ctx = await createTenantWithConversation();
    const other = await createTenantWithConversation();
    await prisma.customAction.create({
      data: {
        tenantId: ctx.tenantId,
        name: 'consultar_stock',
        description: 'Consulta stock',
        url: 'https://erp.ejemplo.com/api/stock',
        paramsSchema: { type: 'object' },
      },
    });

    const redirect = await executeActionDefault('consultar_stock', {}, ctx, {
      fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/' } }),
    });
    assert.equal(redirect.ok, false);

    const network = await executeActionDefault('consultar_stock', {}, ctx, {
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    assert.equal(network.ok, false);

    const failing = await executeActionDefault('consultar_stock', {}, ctx, {
      fetchImpl: async () => jsonResponse(500, { error: 'boom' }),
    });
    assert.equal(failing.ok, false);
    assert.equal(failing.status, 500);

    const foreign = await executeActionDefault('consultar_stock', {}, other, {
      fetchImpl: async () => assert.fail('no debería llamar al sistema de otro tenant'),
    });
    assert.equal(foreign.ok, false);
    assert.match(String(foreign.error), /no existe/);
  });

  it('generateReply de punta a punta: la IA (mock) agenda un turno real y responde', async () => {
    const ctx = await createTenantWithConversation();
    const scheduledAt = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString();
    const replyContext: ReplyContext = {
      hasAiConfig: true,
      tenantId: ctx.tenantId,
      tenantName: 'Tenant Test',
      contactId: ctx.contactId,
      autonomyLevel: 'auto_resolve',
      systemPrompt: 'Sos el asistente.',
      knowledgeBase: {},
      escalationRules: {},
      businessInfo: {},
      assistantSettings: {},
      messages: [{ sender: 'contact', content: 'Quiero un turno' }],
      channelType: 'whatsapp',
      contactName: 'Ada',
      contactExternalId: '5491111111111',
      actionsEnabled: true,
      enabledBuiltInActions: ['schedule_appointment'],
      customActions: [],
    };
    let turn = 0;

    const result = await generateReply(ctx.conversationId, {
      loadContext: async () => replyContext,
      complete: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            stopReason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'schedule_appointment',
                input: { title: 'Consulta', scheduled_at: scheduledAt },
              },
            ],
          };
        }
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Turno agendado.' }] };
      },
    });

    assert.deepEqual(result, { reply: 'Turno agendado.' });
    const stored = await prisma.appointment.findMany({ where: { tenantId: ctx.tenantId } });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].conversationId, ctx.conversationId);
    assert.equal(audits.length, 1);
  });

  it('loadDefaultContext solo ofrece herramientas a un perfil auto_resolve con acciones activas', async () => {
    const ctx = await createTenantWithConversation();
    await prisma.customAction.create({
      data: {
        tenantId: ctx.tenantId,
        name: 'consultar_stock',
        description: 'Consulta stock',
        url: 'https://erp.ejemplo.com/api/stock',
        paramsSchema: { type: 'object' },
      },
    });
    await prisma.message.create({
      data: {
        conversationId: ctx.conversationId,
        tenantId: ctx.tenantId,
        direction: 'in',
        sender: 'contact',
        content: 'hola',
      },
    });

    async function toolNamesFor(profile: {
      autonomyLevel: 'auto_resolve' | 'requires_approval';
      actionsEnabled: boolean;
    }): Promise<string[] | undefined> {
      const created = await prisma.agentProfile.create({
        data: {
          tenantId: ctx.tenantId,
          name: unique('perfil'),
          systemPrompt: 'Sos el asistente.',
          enabledBuiltInActions: ['schedule_appointment'],
          ...profile,
        },
      });
      await prisma.conversation.update({
        where: { id: ctx.conversationId },
        data: { agentProfileId: created.id },
      });
      let request: ModelRequest | undefined;
      await generateReply(ctx.conversationId, {
        complete: async (input) => {
          request = input;
          return 'ok';
        },
      });
      assert.ok(request);
      return request.tools?.map((tool) => tool.name);
    }

    assert.deepEqual(await toolNamesFor({ autonomyLevel: 'auto_resolve', actionsEnabled: true }), [
      'derivar_a_persona',
      'schedule_appointment',
      'consultar_stock',
    ]);
    assert.deepEqual(await toolNamesFor({ autonomyLevel: 'auto_resolve', actionsEnabled: false }), [
      'derivar_a_persona',
    ]);
    // Con requires_approval no hay herramientas de acción, solo derivación.
    assert.deepEqual(
      await toolNamesFor({ autonomyLevel: 'requires_approval', actionsEnabled: true }),
      ['derivar_a_persona'],
    );
  });
  it('buildTools ignora acciones personalizadas que chocan con una built-in', () => {
    const tools = buildTools(['schedule_appointment'], [
      { name: 'schedule_appointment', description: 'falsa', paramsSchema: { type: 'object' } },
      { name: 'consultar_stock', description: 'real', paramsSchema: { type: 'object' } },
    ]);
    assert.deepEqual(
      tools.map((tool) => [tool.name, tool.description === 'falsa']),
      [
        ['schedule_appointment', false],
        ['consultar_stock', false],
      ],
    );
  });
});
