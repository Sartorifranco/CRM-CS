import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ModelRequest } from './AIEngineService';
import {
  buildOpenAIChatBody,
  completeWithOpenAICompatible,
  getAiProvider,
  isAiConfigured,
  modelRequestToOpenAIMessages,
  openAICompatibleConfig,
  openAIResponseToModelResponse,
  resetTrialAiProviderWarningForTests,
  resolveDefaultModel,
  type FetchImpl,
  type OpenAICompatibleConfig,
} from './openai-compatible';

const ENV_KEYS = [
  'AI_PROVIDER',
  'AI_MODEL',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function snapshotEnv(): void {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
}

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const previous = savedEnv[key];
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
  resetTrialAiProviderWarningForTests();
}

snapshotEnv();
afterEach(restoreEnv);

function baseConfig(
  overrides: Partial<OpenAICompatibleConfig> = {},
): OpenAICompatibleConfig {
  return {
    provider: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: 'test-key-secret',
    includeParallelToolCalls: true,
    ...overrides,
  };
}

function textRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: 'llama-3.3-70b-versatile',
    system: 'Sos el asistente.',
    messages: [{ role: 'user', content: 'hola' }],
    ...overrides,
  };
}

describe('traducción ModelRequest → OpenAI', () => {
  it('pone system como primer mensaje y copia mensajes de texto', () => {
    const messages = modelRequestToOpenAIMessages('sistema', [
      { role: 'user', content: 'hola' },
      { role: 'assistant', content: 'chau' },
    ]);
    assert.deepEqual(messages, [
      { role: 'system', content: 'sistema' },
      { role: 'user', content: 'hola' },
      { role: 'assistant', content: 'chau' },
    ]);
  });

  it('traduce tools Anthropic → function tools y tool_choice auto', () => {
    const body = buildOpenAIChatBody(
      textRequest({
        tools: [
          {
            name: 'schedule_appointment',
            description: 'Agenda un turno',
            input_schema: {
              type: 'object',
              properties: { title: { type: 'string' } },
              required: ['title'],
            },
          },
        ],
      }),
      { includeParallelToolCalls: true },
    );
    assert.deepEqual(body.tools, [
      {
        type: 'function',
        function: {
          name: 'schedule_appointment',
          description: 'Agenda un turno',
          parameters: {
            type: 'object',
            properties: { title: { type: 'string' } },
            required: ['title'],
          },
        },
      },
    ]);
    assert.equal(body.tool_choice, 'auto');
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.max_tokens, 1024);
  });

  it('omite parallel_tool_calls para gemini (el endpoint OpenAI-compatible lo rechaza)', () => {
    const withFlag = buildOpenAIChatBody(
      textRequest({
        tools: [
          {
            name: 'consultar_stock',
            description: 'Stock',
            input_schema: { type: 'object', properties: {} },
          },
        ],
      }),
      { includeParallelToolCalls: true },
    );
    const gemini = buildOpenAIChatBody(
      textRequest({
        tools: [
          {
            name: 'consultar_stock',
            description: 'Stock',
            input_schema: { type: 'object', properties: {} },
          },
        ],
      }),
      { includeParallelToolCalls: false },
    );
    assert.equal(withFlag.parallel_tool_calls, false);
    assert.equal('parallel_tool_calls' in gemini, false);
    assert.equal(openAICompatibleConfig('gemini', 'k').includeParallelToolCalls, false);
    assert.equal(openAICompatibleConfig('groq', 'k').includeParallelToolCalls, true);
    assert.equal(openAICompatibleConfig('openrouter', 'k').includeParallelToolCalls, true);
  });

  it('traduce ida y vuelta tool_use → tool_result a mensajes OpenAI', () => {
    const messages = modelRequestToOpenAIMessages('sys', [
      { role: 'user', content: 'quiero un turno' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Voy a agendar.' },
          {
            type: 'tool_use',
            id: 'call_1',
            name: 'schedule_appointment',
            input: { title: 'Corte', scheduled_at: '2026-12-01T15:00:00-03:00' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: JSON.stringify({ ok: true, appointmentId: 'apt-1' }),
          },
        ],
      },
    ]);

    assert.deepEqual(messages, [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'quiero un turno' },
      {
        role: 'assistant',
        content: 'Voy a agendar.',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'schedule_appointment',
              arguments: JSON.stringify({
                title: 'Corte',
                scheduled_at: '2026-12-01T15:00:00-03:00',
              }),
            },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_1',
        name: 'schedule_appointment',
        content: JSON.stringify({ ok: true, appointmentId: 'apt-1' }),
      },
    ]);
  });

  it('antepone ERROR: al contenido de tool_result con is_error', () => {
    const messages = modelRequestToOpenAIMessages('sys', [
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_err',
            content: JSON.stringify({ ok: false, error: 'falló' }),
            is_error: true,
          },
        ],
      },
    ]);
    assert.deepEqual(messages[1], {
      role: 'tool',
      tool_call_id: 'call_err',
      content: `ERROR: ${JSON.stringify({ ok: false, error: 'falló' })}`,
    });
  });
});

describe('respuesta OpenAI → ModelResponse', () => {
  it('respuesta de texto', () => {
    assert.deepEqual(
      openAIResponseToModelResponse({
        choices: [{ message: { content: 'Hola' } }],
      }),
      { stopReason: 'end_turn', content: [{ type: 'text', text: 'Hola' }] },
    );
  });

  it('respuesta con tool call (solo la primera)', () => {
    assert.deepEqual(
      openAIResponseToModelResponse({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_a',
                  type: 'function',
                  function: {
                    name: 'consultar_stock',
                    arguments: '{"sku":"A1"}',
                  },
                },
                {
                  id: 'call_b',
                  type: 'function',
                  function: { name: 'otra', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
      {
        stopReason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'call_a', name: 'consultar_stock', input: { sku: 'A1' } },
        ],
      },
    );
  });

  it('JSON inválido en arguments → input {}', () => {
    assert.deepEqual(
      openAIResponseToModelResponse({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'call_bad',
                  type: 'function',
                  function: { name: 'consultar_stock', arguments: '{no-json' },
                },
              ],
            },
          },
        ],
      }),
      {
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: 'call_bad', name: 'consultar_stock', input: {} }],
      },
    );
  });
});

describe('completeWithOpenAICompatible (fetch falso)', () => {
  it('manda Authorization Bearer y parsea texto', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchImpl: FetchImpl = async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await completeWithOpenAICompatible(
      baseConfig(),
      textRequest(),
      fetchImpl,
    );
    assert.equal(capturedUrl, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(
      (capturedInit?.headers as Record<string, string>).Authorization,
      'Bearer test-key-secret',
    );
    assert.deepEqual(result, {
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'ok' }],
    });
  });

  it('429 → mensaje de cuota sin filtrar la clave', async () => {
    const fetchImpl: FetchImpl = async () =>
      new Response(JSON.stringify({ error: 'rate limit test-key-secret' }), { status: 429 });

    await assert.rejects(
      () => completeWithOpenAICompatible(baseConfig(), textRequest(), fetchImpl),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Cuota agotada del proveedor groq \(429\)/);
        assert.equal(error.message.includes('test-key-secret'), false);
        return true;
      },
    );
  });

  it('500 → Error con proveedor y status, cuerpo truncado, sin la clave', async () => {
    const longBody = `boom ${'x'.repeat(300)} test-key-secret`;
    const fetchImpl: FetchImpl = async () => new Response(longBody, { status: 500 });

    await assert.rejects(
      () => completeWithOpenAICompatible(baseConfig(), textRequest(), fetchImpl),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /proveedor groq \(HTTP 500\)/);
        assert.ok(error.message.length < 280);
        assert.equal(error.message.includes('test-key-secret'), false);
        return true;
      },
    );
  });
});

describe('selección de proveedor y modelo', () => {
  it('AI_PROVIDER por defecto es anthropic y modelos default / AI_MODEL', () => {
    delete process.env.AI_PROVIDER;
    delete process.env.AI_MODEL;
    assert.equal(getAiProvider(), 'anthropic');
    assert.equal(resolveDefaultModel(), 'claude-haiku-5-5');

    process.env.AI_PROVIDER = 'gemini';
    assert.equal(getAiProvider(), 'gemini');
    assert.equal(resolveDefaultModel(), 'gemini-2.5-flash');

    process.env.AI_PROVIDER = 'groq';
    assert.equal(resolveDefaultModel(), 'llama-3.3-70b-versatile');

    process.env.AI_PROVIDER = 'openrouter';
    assert.equal(resolveDefaultModel(), 'meta-llama/llama-3.3-70b-instruct:free');

    process.env.AI_MODEL = 'mi-modelo-custom';
    assert.equal(resolveDefaultModel(), 'mi-modelo-custom');
  });

  it('isAiConfigured depende de la clave del proveedor activo', () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    process.env.AI_PROVIDER = 'anthropic';
    assert.equal(isAiConfigured(), false);
    process.env.ANTHROPIC_API_KEY = 'sk-ant';
    assert.equal(isAiConfigured(), true);

    process.env.AI_PROVIDER = 'gemini';
    assert.equal(isAiConfigured(), false);
    process.env.GEMINI_API_KEY = 'gem-key';
    assert.equal(isAiConfigured(), true);
    // Clave de otro proveedor no cuenta
    delete process.env.GEMINI_API_KEY;
    process.env.GROQ_API_KEY = 'groq-key';
    assert.equal(isAiConfigured(), false);

    process.env.AI_PROVIDER = 'groq';
    assert.equal(isAiConfigured(), true);

    process.env.AI_PROVIDER = 'openrouter';
    assert.equal(isAiConfigured(), false);
    process.env.OPENROUTER_API_KEY = 'or-key';
    assert.equal(isAiConfigured(), true);
  });
});

describe('casos del loop de herramientas (revisión)', () => {
  it('(a) assistant con texto + tool_use → UN solo mensaje con content y tool_calls', () => {
    const out = modelRequestToOpenAIMessages('sys', [
      { role: 'user', content: 'quiero un turno' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Un segundo, lo agendo.' },
          { type: 'tool_use', id: 'call_1', name: 'schedule_appointment', input: { title: 'x' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"ok":true}' }],
      },
    ]);
    const assistants = out.filter((m) => m.role === 'assistant');
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0]!.content, 'Un segundo, lo agendo.');
    assert.equal((assistants[0]!.tool_calls as unknown[]).length, 1);
    // el mensaje tool va justo después, con el mismo id y el nombre de la herramienta
    const idx = out.indexOf(assistants[0]!);
    assert.deepEqual(out[idx + 1], {
      role: 'tool',
      tool_call_id: 'call_1',
      name: 'schedule_appointment',
      content: '{"ok":true}',
    });
  });

  it('(b) tool_call sin id → id sintético; el replay usa el mismo id', () => {
    const response = openAIResponseToModelResponse({
      choices: [
        {
          message: {
            tool_calls: [{ type: 'function', function: { name: 'consultar_stock', arguments: '{}' } }],
          },
        },
      ],
    });
    const block = response.content[0];
    assert.ok(block && block.type === 'tool_use');
    assert.ok(block.id.length > 0);
    const second = openAIResponseToModelResponse({
      choices: [
        { message: { tool_calls: [{ id: '', function: { name: 'consultar_stock', arguments: '{}' } }] } },
      ],
    }).content[0];
    assert.ok(second && second.type === 'tool_use');
    assert.notEqual(second.id, block.id, 'ids únicos entre vueltas');

    const out = modelRequestToOpenAIMessages('sys', [
      { role: 'assistant', content: [block] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: block.id, content: '{}' }] },
    ]);
    const call = (out[1]!.tool_calls as Array<{ id: string }>)[0]!;
    assert.equal(call.id, block.id);
    assert.equal(out[2]!.tool_call_id, block.id);
  });

  it('(c) arguments vacío → {} y arguments ya-objeto → se conserva', () => {
    const mk = (args: unknown) =>
      openAIResponseToModelResponse({
        choices: [{ message: { tool_calls: [{ id: 'c', function: { name: 'n', arguments: args as string } }] } }],
      }).content[0];
    const empty = mk('');
    assert.ok(empty && empty.type === 'tool_use');
    assert.deepEqual(empty.input, {});
    const obj = mk({ sku: 'A1' });
    assert.ok(obj && obj.type === 'tool_use');
    assert.deepEqual(obj.input, { sku: 'A1' });
  });

  it('(d) 200 con body {error} y choices vacío → Error (no respuesta vacía)', async () => {
    const mk = (payload: unknown): FetchImpl =>
      (async () => new Response(JSON.stringify(payload), { status: 200 })) as FetchImpl;
    await assert.rejects(
      completeWithOpenAICompatible(baseConfig(), textRequest(), mk({ error: { message: 'x' } })),
    );
    await assert.rejects(completeWithOpenAICompatible(baseConfig(), textRequest(), mk({ choices: [] })));
  });

  it('(e) content null o array de partes', () => {
    assert.deepEqual(openAIResponseToModelResponse({ choices: [{ message: { content: null } }] }), {
      stopReason: 'end_turn',
      content: [],
    });
    assert.deepEqual(
      openAIResponseToModelResponse({
        choices: [{ message: { content: [{ text: 'Ho' }, { text: 'la' }] } }],
      }).content,
      [{ type: 'text', text: 'Hola' }],
    );
  });

  it('(f) 400 tool_use_failed → Error con proveedor, status y código', async () => {
    const f = (async () =>
      new Response('{"error":{"code":"tool_use_failed","message":"Failed to call a function"}}', {
        status: 400,
      })) as FetchImpl;
    await assert.rejects(completeWithOpenAICompatible(baseConfig(), textRequest(), f), (error: Error) => {
      assert.match(error.message, /groq/);
      assert.match(error.message, /400/);
      assert.match(error.message, /tool_use_failed/);
      return true;
    });
  });

  it('(g) gemini: sin parallel_tool_calls, reasoning_effort y max_tokens ampliado; schema saneado', () => {
    const body = buildOpenAIChatBody(
      textRequest({
        tools: [
          {
            name: 'accion',
            description: 'd',
            input_schema: {
              $schema: 'http://json-schema.org/draft-07/schema#',
              type: 'object',
              additionalProperties: false,
              properties: { a: { type: 'object', additionalProperties: true, properties: {} } },
            },
          },
        ],
      }),
      openAICompatibleConfig('gemini', 'k'),
    );
    assert.equal('parallel_tool_calls' in body, false);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.max_tokens, 4096);
    const params = (body.tools as Array<{ function: { parameters: Record<string, unknown> } }>)[0]!.function
      .parameters;
    assert.equal('$schema' in params, false);
    assert.equal('additionalProperties' in params, false);
    assert.deepEqual(params.properties, { a: { type: 'object', properties: {} } });

    const groq = buildOpenAIChatBody(textRequest(), openAICompatibleConfig('groq', 'k'));
    assert.equal('reasoning_effort' in groq, false);
    assert.equal(groq.max_tokens, 1024);
  });

  it('tool_result vacío se manda como {} y con is_error lleva ERROR:', () => {
    const out = modelRequestToOpenAIMessages('s', [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'n', input: {} }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'x', content: '  ' },
          { type: 'tool_result', tool_use_id: 'x', content: '{"ok":false}', is_error: true },
        ],
      },
    ]);
    assert.equal(out[2]!.content, '{}');
    assert.equal(out[3]!.content, 'ERROR: {"ok":false}');
  });
});
