import type {
  ModelContentBlock,
  ModelInputBlock,
  ModelMessage,
  ModelRequest,
  ModelResponse,
} from './AIEngineService';
import type { ToolDefinition } from './actions';

export type AiProvider = 'anthropic' | 'gemini' | 'groq' | 'openrouter';

export const REQUEST_TIMEOUT_MS = 20_000;
const GEMINI_MAX_TOKENS = 4096;

const DEFAULT_MODELS: Record<AiProvider, string> = {
  anthropic: 'claude-haiku-5-5',
  gemini: 'gemini-2.5-flash',
  groq: 'llama-3.3-70b-versatile',
  openrouter: 'meta-llama/llama-3.3-70b-instruct:free',
};

const PROVIDER_BASE_URLS: Record<Exclude<AiProvider, 'anthropic'>, string> = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

const PROVIDER_API_KEY_ENV: Record<AiProvider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  groq: 'GROQ_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

export interface OpenAICompatibleConfig {
  provider: Exclude<AiProvider, 'anthropic'>;
  baseUrl: string;
  apiKey: string;
  /**
   * Gemini rechaza `parallel_tool_calls` en su endpoint OpenAI-compatible.
   * Groq y OpenRouter lo aceptan; lo mandamos en false para una acción por vuelta.
   */
  includeParallelToolCalls: boolean;
}

export type FetchImpl = typeof fetch;

interface OpenAIToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string | Record<string, unknown> | null };
}

interface OpenAIChatResponse {
  error?: unknown;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | Array<{ text?: unknown }> | null;
      tool_calls?: OpenAIToolCall[];
    };
  }>;
}

let trialWarningLogged = false;

export function getAiProvider(): AiProvider {
  const raw = (process.env.AI_PROVIDER ?? 'anthropic').trim().toLowerCase();
  if (raw === 'gemini' || raw === 'groq' || raw === 'openrouter' || raw === 'anthropic') {
    return raw;
  }
  return 'anthropic';
}

export function resolveDefaultModel(provider: AiProvider = getAiProvider()): string {
  const override = process.env.AI_MODEL?.trim();
  if (override) {
    return override;
  }
  return DEFAULT_MODELS[provider];
}

export function getProviderApiKey(provider: AiProvider = getAiProvider()): string | undefined {
  const envName = PROVIDER_API_KEY_ENV[provider];
  return process.env[envName];
}

export function isAiConfigured(provider: AiProvider = getAiProvider()): boolean {
  return Boolean(getProviderApiKey(provider)?.trim());
}

export function warnTrialAiProviderOnce(provider: AiProvider = getAiProvider()): void {
  if (trialWarningLogged || provider === 'anthropic') {
    return;
  }
  trialWarningLogged = true;
  console.warn(
    `IA en modo prueba con ${provider}: no usar con datos reales de clientes.`,
  );
}

/** Solo para tests: reinicia el flag del warning de modo prueba. */
export function resetTrialAiProviderWarningForTests(): void {
  trialWarningLogged = false;
}

export function openAICompatibleConfig(
  provider: Exclude<AiProvider, 'anthropic'>,
  apiKey: string,
): OpenAICompatibleConfig {
  return {
    provider,
    baseUrl: PROVIDER_BASE_URLS[provider],
    apiKey,
    // Gemini: no mandar parallel_tool_calls (el endpoint OpenAI-compatible lo rechaza).
    includeParallelToolCalls: provider !== 'gemini',
  };
}

function truncateBody(body: string, apiKey: string, max = 200): string {
  const redacted = apiKey ? body.split(apiKey).join('[redacted]') : body;
  const trimmed = redacted.trim();
  if (trimmed.length <= max) {
    return trimmed;
  }
  return trimmed.slice(0, max);
}

/** Keywords de JSON Schema que el endpoint OpenAI-compatible de Gemini rechaza. */
const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set(['$schema', 'additionalProperties']);

function sanitizeSchemaForGemini(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeSchemaForGemini);
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) {
        continue;
      }
      out[key] = sanitizeSchemaForGemini(child);
    }
    return out;
  }
  return value;
}

function toolDefinitionsToOpenAI(tools: ToolDefinition[], provider?: AiProvider) {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      // Un schema raro de una acción propia haría fallar toda la llamada con 400.
      parameters:
        provider === 'gemini' ? sanitizeSchemaForGemini(tool.input_schema) : tool.input_schema,
    },
  }));
}

function blocksToOpenAIMessages(
  role: 'user' | 'assistant',
  blocks: ModelInputBlock[],
  toolNames: Map<string, string>,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];

  if (role === 'assistant') {
    const texts: string[] = [];
    const toolCalls: Array<Record<string, unknown>> = [];
    for (const block of blocks) {
      if (block.type === 'text') {
        texts.push(block.text);
      } else if (block.type === 'tool_use') {
        toolNames.set(block.id, block.name);
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }
    const message: Record<string, unknown> = { role: 'assistant' };
    const text = texts.join('\n');
    if (text) {
      message.content = text;
    } else if (toolCalls.length === 0) {
      message.content = '';
    } else {
      message.content = null;
    }
    if (toolCalls.length > 0) {
      message.tool_calls = toolCalls;
    }
    out.push(message);
    return out;
  }

  // user: text → user; tool_result → tool (pueden salir varios mensajes)
  let pendingText = '';
  const flushText = () => {
    if (!pendingText) {
      return;
    }
    out.push({ role: 'user', content: pendingText });
    pendingText = '';
  };
  for (const block of blocks) {
    if (block.type === 'text') {
      pendingText = pendingText ? `${pendingText}\n${block.text}` : block.text;
    } else if (block.type === 'tool_result') {
      flushText();
      const raw = block.content.trim() ? block.content : '{}';
      const content = block.is_error ? `ERROR: ${raw}` : raw;
      const name = toolNames.get(block.tool_use_id);
      out.push({
        role: 'tool',
        tool_call_id: block.tool_use_id,
        // Gemini usa el nombre para mapear la respuesta; OpenAI/Groq lo toleran.
        ...(name ? { name } : {}),
        content,
      });
    }
  }
  flushText();
  return out;
}

export function modelRequestToOpenAIMessages(
  system: string,
  messages: ModelMessage[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: 'system', content: system }];
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    if (typeof message.content === 'string') {
      out.push({ role: message.role, content: message.content });
      continue;
    }
    out.push(...blocksToOpenAIMessages(message.role, message.content, toolNames));
  }
  return out;
}

export function buildOpenAIChatBody(
  request: ModelRequest,
  config: Pick<OpenAICompatibleConfig, 'includeParallelToolCalls'> &
    Partial<Pick<OpenAICompatibleConfig, 'provider'>>,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: modelRequestToOpenAIMessages(request.system, request.messages),
    max_tokens: config.provider === 'gemini' ? GEMINI_MAX_TOKENS : 1024,
  };
  if (config.provider === 'gemini') {
    // Los tokens de razonamiento cuentan contra max_tokens: sin esto 2.5 Flash puede
    // devolver content vacío con finish_reason 'length'.
    body.reasoning_effort = 'low';
  }
  const hasTools = request.tools !== undefined && request.tools.length > 0;
  if (hasTools && request.tools) {
    body.tools = toolDefinitionsToOpenAI(request.tools, config.provider);
    body.tool_choice = 'auto';
    if (config.includeParallelToolCalls) {
      body.parallel_tool_calls = false;
    }
  }
  return body;
}

function parseToolInput(raw: unknown): unknown {
  if (typeof raw === 'object' && raw !== null) {
    return raw; // algunos proveedores ya devuelven el objeto parseado
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return {};
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

function messageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'object' &&
        part !== null &&
        typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
      )
      .join('');
  }
  return '';
}

function newToolCallId(): string {
  return `call_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

export function openAIResponseToModelResponse(data: OpenAIChatResponse): ModelResponse {
  if (data.error) {
    // Algunos proveedores (OpenRouter) devuelven 200 con {error}.
    throw new Error('El proveedor devolvió un error en una respuesta 200');
  }
  const choice = data.choices?.[0];
  if (!choice) {
    throw new Error('El proveedor no devolvió ninguna respuesta (choices vacío)');
  }
  const message = choice.message;
  const content: ModelContentBlock[] = [];
  const text = messageText(message?.content);
  if (text.length > 0) {
    content.push({ type: 'text', text });
  }

  const toolCalls = message?.tool_calls;
  // Una acción por vuelta, igual que con Claude (disable_parallel_tool_use).
  const first = Array.isArray(toolCalls) ? toolCalls[0] : undefined;
  if (first) {
    content.push({
      type: 'tool_use',
      // Gemini a veces no manda id: uno propio y único, que se reenvía igual en el replay.
      id: typeof first.id === 'string' && first.id ? first.id : newToolCallId(),
      name: first.function?.name ?? '',
      input: parseToolInput(first.function?.arguments),
    });
  }

  if (content.length === 0 && choice.finish_reason === 'length') {
    console.warn('El proveedor cortó la respuesta por longitud (finish_reason=length) sin texto');
  }

  return {
    stopReason: first ? 'tool_use' : 'end_turn',
    content,
  };
}

export async function completeWithOpenAICompatible(
  config: OpenAICompatibleConfig,
  request: ModelRequest,
  fetchImpl: FetchImpl = fetch,
): Promise<ModelResponse> {
  const url = `${config.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const body = buildOpenAIChatBody(request, config);

  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch {
      bodyText = '';
    }
    const snippet = truncateBody(bodyText, config.apiKey);
    if (response.status === 429) {
      throw new Error(`Cuota agotada del proveedor ${config.provider} (429)`);
    }
    const detail = snippet ? `: ${snippet}` : '';
    throw new Error(
      `Error del proveedor ${config.provider} (HTTP ${response.status})${detail}`,
    );
  }

  const data = (await response.json()) as OpenAIChatResponse;
  return openAIResponseToModelResponse(data);
}
