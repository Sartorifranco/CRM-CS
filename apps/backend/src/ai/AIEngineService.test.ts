import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ModelRequest, ModelResponse, ReplyContext } from './AIEngineService';

process.env.DATABASE_URL ??= 'postgresql://user:password@127.0.0.1:5432/crm?schema=public';
delete process.env.ANTHROPIC_API_KEY;

function context(overrides: Partial<ReplyContext> = {}): ReplyContext {
  return {
    hasAiConfig: true,
    tenantId: 'tenant-1',
    tenantName: 'Tienda Demo',
    contactId: 'contact-1',
    actionsEnabled: false,
    enabledBuiltInActions: [],
    customActions: [],
    autonomyLevel: 'auto_resolve',
    systemPrompt: 'Sos el asistente de la tienda.',
    knowledgeBase: { planes: { basico: '10 usd' } },
    escalationRules: { keywords: ['hablar con alguien', 'humano', 'agente'], maxAttempts: 3 },
    businessInfo: {},
    assistantSettings: {},
    messages: [{ sender: 'contact', content: 'hola' }],
    channelType: 'whatsapp',
    contactName: 'Ada',
    contactExternalId: '5491111111111',
    ...overrides,
  };
}

async function loadGenerateReply() {
  const module = await import('./AIEngineService');
  return module.generateReply;
}

describe('generateReply', () => {
  it('escala sin llamar a Claude si el mensaje contiene una palabra clave', async () => {
    const generateReply = await loadGenerateReply();
    let called = false;
    const result = await generateReply('conv-clave', {
      loadContext: async () =>
        context({
          messages: [{ sender: 'contact', content: 'Necesito HABLAR CON ALGUIEN, por favor' }],
        }),
      complete: async () => {
        called = true;
        throw new Error('no debería llamar a la API');
      },
    });

    assert.equal(called, false);
    assert.deepEqual(result, { escalate: true, reason: 'palabra_clave:hablar con alguien' });
  });

  it('escala por maxAttempts sin llamar a Claude', async () => {
    const generateReply = await loadGenerateReply();
    let called = false;
    const result = await generateReply('conv-intentos', {
      loadContext: async () =>
        context({
          escalationRules: { maxAttempts: 3, keywords: ['humano'] },
          messages: [
            { sender: 'contact', content: 'hola' },
            { sender: 'bot', content: 'respuesta 1' },
            { sender: 'contact', content: 'no' },
            { sender: 'bot', content: 'respuesta 2' },
            { sender: 'contact', content: 'no' },
            { sender: 'bot', content: 'respuesta 3' },
            { sender: 'contact', content: 'no' },
            { sender: 'bot', content: 'respuesta 4' },
            { sender: 'contact', content: 'sigo sin resolver' },
          ],
        }),
      complete: async () => {
        called = true;
        return 'no';
      },
    });

    assert.equal(called, false);
    assert.deepEqual(result, { escalate: true, reason: 'max_attempts' });
  });

  it('arma el historial y llama a claude-haiku-5-5 si no hay regla de escalamiento', async () => {
    const generateReply = await loadGenerateReply();
    let request: ModelRequest | undefined;
    const result = await generateReply('conv-ok', {
      loadContext: async () =>
        context({
          escalationRules: { keywords: ['humano'], maxAttempts: 0 },
          messages: [
            { sender: 'contact', content: 'hola' },
            { sender: 'bot', content: 'te leo' },
            { sender: 'human', content: 'ya lo veo' },
            { sender: 'contact', content: 'sigo con la duda' },
          ],
        }),
      complete: async (input) => {
        request = input;
        return 'Te ayudo con eso';
      },
    });

    assert.deepEqual(result, { reply: 'Te ayudo con eso' });
    assert.ok(request);
    assert.equal(request.model, 'claude-haiku-5-5');
    assert.match(request.system, /Instrucciones adicionales/);
    assert.match(request.system, /Sos el asistente de la tienda/);
    assert.match(request.system, /10 usd/);
    assert.match(request.system, /un agente humano ya intervino en esta conversación/);
    assert.match(request.system, /ya lo veo/);
    assert.deepEqual(request.tools?.map((tool) => tool.name), ['derivar_a_persona']);
    assert.deepEqual(request.messages, [
      { role: 'user', content: 'hola' },
      { role: 'assistant', content: 'te leo' },
      { role: 'user', content: 'sigo con la duda' },
    ]);
  });

  it('arma el prompt con businessInfo y assistantSettings, y omite bloques vacíos', async () => {
    const generateReply = await loadGenerateReply();
    let filled: ModelRequest | undefined;
    await generateReply('conv-prompt-lleno', {
      loadContext: async () =>
        context({
          systemPrompt: '',
          knowledgeBase: {},
          businessInfo: {
            rubro: 'Peluquería',
            descripcion: 'Cortes y color',
            zona: '',
            horarios: 'Lun a Vie 9-18',
          },
          assistantSettings: {
            nombreAsistente: 'Luna',
            tono: 'cercano',
            trato: 'vos',
            derivarCuando: ['reclamo', 'pagos_facturas'],
            derivarOtros: 'Si pide descuento especial',
          },
          escalationRules: {},
        }),
      complete: async (input) => {
        filled = input;
        return 'ok';
      },
    });
    assert.ok(filled);
    assert.match(filled.system, /Sos Luna de Tienda Demo/);
    assert.match(filled.system, /por WhatsApp/);
    assert.match(filled.system, /cálida y breve/);
    assert.match(filled.system, /Tratás al cliente de vos/);
    assert.match(filled.system, /Sobre el negocio:/);
    assert.match(filled.system, /Rubro: Peluquería/);
    assert.match(filled.system, /Qué hace: Cortes y color/);
    assert.match(filled.system, /Horarios: Lun a Vie 9-18/);
    assert.doesNotMatch(filled.system, /Zona:/);
    assert.doesNotMatch(filled.system, /Preguntas frecuentes:/);
    assert.doesNotMatch(filled.system, /Instrucciones adicionales:/);
    assert.match(filled.system, /el cliente tiene un reclamo/);
    assert.match(filled.system, /consulta por un pago/);
    assert.match(filled.system, /Si pide descuento especial/);

    let empty: ModelRequest | undefined;
    await generateReply('conv-prompt-vacio', {
      loadContext: async () =>
        context({
          systemPrompt: '',
          knowledgeBase: {},
          businessInfo: {},
          assistantSettings: {},
          escalationRules: {},
        }),
      complete: async (input) => {
        empty = input;
        return 'ok';
      },
    });
    assert.ok(empty);
    assert.match(empty.system, /Sos el asistente virtual de Tienda Demo/);
    assert.doesNotMatch(empty.system, /Sobre el negocio:/);
    assert.doesNotMatch(empty.system, /Preguntas frecuentes:/);
    assert.doesNotMatch(empty.system, /Instrucciones adicionales:/);
    assert.match(empty.system, /el cliente tiene un reclamo/);
    assert.match(empty.system, /pide hablar con una persona/);
    assert.match(empty.system, /no está en la información del negocio/);
  });

  it('perfil viejo sin derivarCuando usa el default en el prompt', async () => {
    const generateReply = await loadGenerateReply();
    let request: ModelRequest | undefined;
    await generateReply('conv-default-derivar', {
      loadContext: async () =>
        context({
          assistantSettings: { tono: 'formal' },
          escalationRules: {},
          systemPrompt: '',
          knowledgeBase: {},
        }),
      complete: async (input) => {
        request = input;
        return 'ok';
      },
    });
    assert.ok(request);
    assert.match(request.system, /cordial y profesional/);
    assert.match(request.system, /el cliente tiene un reclamo/);
    assert.match(request.system, /pide hablar con una persona/);
    assert.match(request.system, /no está en la información del negocio/);
    assert.doesNotMatch(request.system, /pago, cobro o factura/);
  });

  it('devuelve error_ia si la API falla por timeout, rate limit o 5xx', async () => {
    const generateReply = await loadGenerateReply();
    const failure = Object.assign(new Error('timeout'), { status: 504 });
    const result = await generateReply('conv-error', {
      loadContext: async () => context({ messages: [{ sender: 'contact', content: 'hola' }] }),
      complete: async () => {
        throw failure;
      },
    });

    assert.deepEqual(result, { escalate: true, reason: 'error_ia' });
  });

  it('escala sin llamar al modelo si el perfil es always_escalate', async () => {
    const generateReply = await loadGenerateReply();
    const result = await generateReply('conv-manual', {
      loadContext: async () =>
        context({
          autonomyLevel: 'always_escalate',
          messages: [{ sender: 'contact', content: 'hola' }],
        }),
      complete: async () => {
        throw new Error('no debería llamar a la API');
      },
    });

    assert.deepEqual(result, { escalate: true, reason: 'autonomia_manual' });
  });

  it('pide aprobación si el perfil es requires_approval y el modelo responde', async () => {
    const generateReply = await loadGenerateReply();
    const result = await generateReply('conv-aprobacion', {
      loadContext: async () =>
        context({
          autonomyLevel: 'requires_approval',
          messages: [{ sender: 'contact', content: 'hola' }],
        }),
      complete: async () => 'Te ayudo con eso',
    });

    assert.deepEqual(result, { requiresApproval: true, reply: 'Te ayudo con eso' });
  });

  describe('acciones (tool use)', () => {
    function toolUse(id: string, name: string, input: unknown): ModelResponse {
      return { stopReason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] };
    }

    function finalText(text: string): ModelResponse {
      return { stopReason: 'end_turn', content: [{ type: 'text', text }] };
    }

    function actionsContext(overrides: Partial<ReplyContext> = {}): ReplyContext {
      return context({
        actionsEnabled: true,
        enabledBuiltInActions: ['schedule_appointment', 'create_payment_link'],
        customActions: [
          {
            name: 'consultar_stock',
            description: 'Consulta el stock de un producto por SKU.',
            paramsSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
          },
        ],
        escalationRules: {},
        ...overrides,
      });
    }

    it('manda las herramientas, ejecuta el tool_use y devuelve el texto final', async () => {
      const generateReply = await loadGenerateReply();
      const requests: ModelRequest[] = [];
      const executed: Array<{ name: string; input: Record<string, unknown>; ctx: unknown }> = [];
      const responses = [
        toolUse('toolu_1', 'schedule_appointment', {
          title: 'Corte de pelo',
          scheduled_at: '2026-12-01T15:00:00-03:00',
        }),
        finalText('Listo, te agendé el turno.'),
      ];

      const result = await generateReply('conv-tool', {
        loadContext: async () => actionsContext(),
        complete: async (request) => {
          requests.push(structuredClone(request));
          const next = responses.shift();
          assert.ok(next, 'se llamó al modelo más veces de las esperadas');
          return next;
        },
        executeAction: async (name, input, ctx) => {
          executed.push({ name, input, ctx });
          return { ok: true, appointmentId: 'apt-1' };
        },
      });

      assert.deepEqual(result, { reply: 'Listo, te agendé el turno.' });
      assert.deepEqual(executed, [
        {
          name: 'schedule_appointment',
          input: { title: 'Corte de pelo', scheduled_at: '2026-12-01T15:00:00-03:00' },
          ctx: { tenantId: 'tenant-1', contactId: 'contact-1', conversationId: 'conv-tool' },
        },
      ]);

      assert.equal(requests.length, 2);
      assert.deepEqual(
        requests[0].tools?.map((tool) => tool.name),
        ['derivar_a_persona', 'schedule_appointment', 'create_payment_link', 'consultar_stock'],
      );
      const stock = requests[0].tools?.find((tool) => tool.name === 'consultar_stock');
      assert.equal(stock?.description, 'Consulta el stock de un producto por SKU.');
      assert.deepEqual(stock?.input_schema, {
        type: 'object',
        properties: { sku: { type: 'string' } },
        required: ['sku'],
      });

      // La segunda llamada lleva el historial extendido con el tool_use y su tool_result.
      const second = requests[1].messages;
      assert.equal(second.length, 3);
      assert.deepEqual(second[1], {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'schedule_appointment',
            input: { title: 'Corte de pelo', scheduled_at: '2026-12-01T15:00:00-03:00' },
          },
        ],
      });
      assert.deepEqual(second[2], {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: JSON.stringify({ ok: true, appointmentId: 'apt-1' }),
          },
        ],
      });
    });

    it('corta a las 3 vueltas de herramientas y escala si no hay texto', async () => {
      const generateReply = await loadGenerateReply();
      let modelCalls = 0;
      let actionCalls = 0;
      const result = await generateReply('conv-tope', {
        loadContext: async () => actionsContext(),
        complete: async () => {
          modelCalls += 1;
          return toolUse(`toolu_${modelCalls}`, 'consultar_stock', { sku: 'A1' });
        },
        executeAction: async () => {
          actionCalls += 1;
          return { ok: true, stock: 3 };
        },
      });

      assert.deepEqual(result, { escalate: true, reason: 'demasiadas_acciones' });
      assert.equal(actionCalls, 3);
      assert.equal(modelCalls, 4);
    });

    it('al pasar el tope responde con el texto que haya hasta ese momento', async () => {
      const generateReply = await loadGenerateReply();
      let modelCalls = 0;
      const result = await generateReply('conv-tope-texto', {
        loadContext: async () => actionsContext(),
        complete: async () => {
          modelCalls += 1;
          return {
            stopReason: 'tool_use',
            content: [
              { type: 'text', text: 'Estoy revisando el stock.' },
              { type: 'tool_use', id: `toolu_${modelCalls}`, name: 'consultar_stock', input: { sku: 'A1' } },
            ],
          };
        },
        executeAction: async () => ({ ok: true }),
      });

      assert.deepEqual(result, { reply: 'Estoy revisando el stock.' });
      assert.equal(modelCalls, 4);
    });

    it('no ejecuta una herramienta que no se le ofreció y le avisa al modelo', async () => {
      const generateReply = await loadGenerateReply();
      const requests: ModelRequest[] = [];
      let executed = false;
      const responses = [
        toolUse('toolu_x', 'create_payment_link', { description: 'Plan', amount: 100 }),
        finalText('No puedo generar el link.'),
      ];
      const result = await generateReply('conv-no-ofrecida', {
        loadContext: async () =>
          actionsContext({ enabledBuiltInActions: ['schedule_appointment'], customActions: [] }),
        complete: async (request) => {
          requests.push(structuredClone(request));
          return responses.shift() ?? finalText('fin');
        },
        executeAction: async () => {
          executed = true;
          return { ok: true };
        },
      });

      assert.deepEqual(result, { reply: 'No puedo generar el link.' });
      assert.equal(executed, false);
      const toolResult = requests[1].messages[2].content;
      assert.ok(Array.isArray(toolResult));
      assert.equal(toolResult[0].type, 'tool_result');
      assert.equal((toolResult[0] as { is_error?: boolean }).is_error, true);
    });

    it('si la acción falla le pasa el error al modelo y sigue la conversación', async () => {
      const generateReply = await loadGenerateReply();
      const requests: ModelRequest[] = [];
      const responses = [
        toolUse('toolu_f', 'consultar_stock', { sku: 'A1' }),
        finalText('No pude consultar el stock ahora.'),
      ];
      const result = await generateReply('conv-falla', {
        loadContext: async () => actionsContext(),
        complete: async (request) => {
          requests.push(structuredClone(request));
          return responses.shift() ?? finalText('fin');
        },
        executeAction: async () => {
          throw new Error('boom');
        },
      });

      assert.deepEqual(result, { reply: 'No pude consultar el stock ahora.' });
      const toolResult = requests[1].messages[2].content;
      assert.ok(Array.isArray(toolResult));
      assert.equal((toolResult[0] as { is_error?: boolean }).is_error, true);
    });

    it('con actionsEnabled en false ofrece derivar_a_persona y no ejecuta acciones', async () => {
      const generateReply = await loadGenerateReply();
      let request: ModelRequest | undefined;
      const result = await generateReply('conv-sin-acciones', {
        loadContext: async () =>
          actionsContext({ actionsEnabled: false, escalationRules: {} }),
        complete: async (input) => {
          request = input;
          return 'Hola, ¿en qué te ayudo?';
        },
        executeAction: async () => {
          throw new Error('no debería ejecutar acciones');
        },
      });

      assert.deepEqual(result, { reply: 'Hola, ¿en qué te ayudo?' });
      assert.ok(request);
      assert.deepEqual(request.tools?.map((tool) => tool.name), ['derivar_a_persona']);
    });

    it('con actionsEnabled pero sin herramientas de acción solo manda derivar_a_persona', async () => {
      const generateReply = await loadGenerateReply();
      let request: ModelRequest | undefined;
      await generateReply('conv-vacio', {
        loadContext: async () =>
          actionsContext({ enabledBuiltInActions: [], customActions: [] }),
        complete: async (input) => {
          request = input;
          return 'ok';
        },
      });

      assert.ok(request);
      assert.deepEqual(request.tools?.map((tool) => tool.name), ['derivar_a_persona']);
    });

    it('un perfil requires_approval solo recibe derivar_a_persona', async () => {
      const generateReply = await loadGenerateReply();
      let request: ModelRequest | undefined;
      const result = await generateReply('conv-aprobacion-tools', {
        loadContext: async () => actionsContext({ autonomyLevel: 'requires_approval' }),
        complete: async (input) => {
          request = input;
          return 'Te ayudo con eso';
        },
      });

      assert.deepEqual(result, { requiresApproval: true, reply: 'Te ayudo con eso' });
      assert.ok(request);
      assert.deepEqual(request.tools?.map((tool) => tool.name), ['derivar_a_persona']);
    });

    it('derivar_a_persona corta el loop y escala con handoffMessage', async () => {
      const generateReply = await loadGenerateReply();
      let executed = false;
      const result = await generateReply('conv-derivar', {
        loadContext: async () =>
          actionsContext({ actionsEnabled: false, escalationRules: {} }),
        complete: async () =>
          toolUse('toolu_d', 'derivar_a_persona', {
            motivo: '  El cliente pide hablar con alguien  ',
            mensaje_al_cliente: '  Te paso con una persona del equipo.  ',
          }),
        executeAction: async () => {
          executed = true;
          return { ok: true };
        },
      });

      assert.equal(executed, false);
      assert.deepEqual(result, {
        escalate: true,
        reason: 'derivado_ia:El cliente pide hablar con alguien',
        handoffMessage: 'Te paso con una persona del equipo.',
      });
    });

    it('derivar_a_persona sin mensaje_al_cliente omite handoffMessage', async () => {
      const generateReply = await loadGenerateReply();
      const result = await generateReply('conv-derivar-sin-msg', {
        loadContext: async () =>
          actionsContext({ actionsEnabled: false, escalationRules: {} }),
        complete: async () =>
          toolUse('toolu_d2', 'derivar_a_persona', {
            motivo: 'no sé',
            mensaje_al_cliente: '   ',
          }),
      });

      assert.deepEqual(result, {
        escalate: true,
        reason: 'derivado_ia:no sé',
      });
      assert.equal('handoffMessage' in result, false);
    });
  });
});