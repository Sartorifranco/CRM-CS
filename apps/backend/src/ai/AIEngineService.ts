import Anthropic from '@anthropic-ai/sdk';
import type { AgentAutonomyLevel } from '@prisma/client';
import { decideMediaReply, mediaTranscriptLabel } from './media-reply';
import { customerHistoryForAi } from '../lib/contact-history';
import { prisma } from '../db/prisma';
import {
  buildTools,
  executeActionDefault,
  type ActionContext,
  type CustomActionSummary,
  type ToolDefinition,
} from './actions';
import {
  completeWithOpenAICompatible,
  getAiProvider,
  getProviderApiKey,
  openAICompatibleConfig,
  resolveDefaultModel,
  REQUEST_TIMEOUT_MS,
  warnTrialAiProviderOnce,
  type AiProvider,
} from './openai-compatible';

export { getAiProvider, isAiConfigured, resolveDefaultModel, warnTrialAiProviderOnce } from './openai-compatible';
export type { AiProvider } from './openai-compatible';

const MAX_HISTORY = 20;
/** Tope duro de vueltas de herramientas por respuesta: cada vuelta es una llamada paga a la API. */
export const MAX_TOOL_TURNS = 3;

export interface ReplyContext {
  hasAiConfig: boolean;
  tenantId: string;
  tenantName: string;
  contactId: string;
  autonomyLevel: AgentAutonomyLevel;
  systemPrompt: string;
  knowledgeBase: unknown;
  escalationRules: unknown;
  businessInfo: unknown;
  assistantSettings: unknown;
  messages: Array<{ sender: 'bot' | 'human' | 'contact'; content: string; contentType?: string }>;
  channelType: string;
  contactName: string;
  contactExternalId: string | null;
  /** Compras y presupuestos anteriores del cliente, ya resumidos. */
  customerHistory?: string | null;
  actionsEnabled: boolean;
  enabledBuiltInActions: string[];
  customActions: CustomActionSummary[];
}

export type ModelContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown };

export type ModelInputBlock =
  | ModelContentBlock
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

export interface ModelMessage {
  role: 'user' | 'assistant';
  content: string | ModelInputBlock[];
}

export interface ModelRequest {
  model: string;
  system: string;
  messages: ModelMessage[];
  /** Solo se manda si hay al menos una herramienta habilitada. */
  tools?: ToolDefinition[];
}

export interface ModelResponse {
  stopReason: 'tool_use' | 'end_turn';
  content: ModelContentBlock[];
}

export type ExecuteAction = (
  name: string,
  input: Record<string, unknown>,
  ctx: ActionContext,
) => Promise<Record<string, unknown>>;

export interface GenerateReplyOptions {
  /** Por defecto el modelo del proveedor activo (`AI_PROVIDER` / `AI_MODEL`). */
  model?: string;
  loadContext?: (conversationId: string) => Promise<ReplyContext>;
  /** Un string plano equivale a una respuesta de solo texto (`end_turn`). */
  complete?: (request: ModelRequest) => Promise<string | ModelResponse>;
  /** Por defecto `executeActionDefault` (turnos, Mercado Pago y acciones del tenant). */
  executeAction?: ExecuteAction;
}

export type GenerateReplyResult =
  | { reply: string }
  | { escalate: true; reason: string; handoffMessage?: string }
  | { requiresApproval: true; reply: string };

const DERIVAR_TOOL_NAME = 'derivar_a_persona';

const DEFAULT_DERIVAR_CUANDO = ['reclamo', 'pide_persona', 'no_sabe'] as const;

const DERIVAR_CUANDO_LABELS: Record<string, string> = {
  reclamo: 'el cliente tiene un reclamo o está enojado',
  pide_persona: 'pide hablar con una persona',
  no_sabe: 'te pregunta algo que no está en la información del negocio',
  pagos_facturas: 'consulta por un pago, cobro o factura',
  datos_sensibles: 'comparte o pide datos personales sensibles',
};

const BUSINESS_INFO_LABELS: Array<{ key: string; label: string }> = [
  { key: 'rubro', label: 'Rubro' },
  { key: 'descripcion', label: 'Qué hace' },
  { key: 'zona', label: 'Zona' },
  { key: 'horarios', label: 'Horarios' },
  { key: 'mediosDePago', label: 'Medios de pago' },
  { key: 'envios', label: 'Envíos' },
  { key: 'web', label: 'Web' },
  { key: 'otros', label: 'Otros datos' },
];

const DERIVAR_TOOL: ToolDefinition = {
  name: DERIVAR_TOOL_NAME,
  description:
    'Derivá la conversación a una persona del equipo. Usala cuando no puedas resolver con la ' +
    'información que tenés, o en los casos listados en las reglas de derivación. ' +
    'El mensaje_al_cliente se le muestra al cliente antes de pasarlo con alguien.',
  input_schema: {
    type: 'object',
    properties: {
      motivo: {
        type: 'string',
        description: 'Por qué necesitás derivar, en pocas palabras.',
      },
      mensaje_al_cliente: {
        type: 'string',
        description:
          'Mensaje corto para el cliente avisando que lo vas a pasar con una persona del equipo.',
      },
    },
    required: ['motivo', 'mensaje_al_cliente'],
  },
};

interface TextMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface Transcript {
  messages: TextMessage[];
  humanIntervened: boolean;
  humanLines: string[];
}

function asRules(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function formatKnowledgeBase(value: unknown): string {
  return formatValue(value).trim();
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => formatValue(item).trim())
      .filter((item) => item !== '')
      .map((item) =>
        item
          .split('\n')
          .map((line, index) => (index === 0 ? `- ${line}` : `  ${line}`))
          .join('\n'),
      )
      .join('\n');
  }
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, nested]) => {
        const text = formatValue(nested).trim();
        if (!text) {
          return '';
        }
        if (text.includes('\n') || text.startsWith('- ')) {
          return `${key}:\n${text}`;
        }
        return `${key}: ${text}`;
      })
      .filter((line) => line !== '')
      .join('\n');
  }
  return '';
}

function readKeywords(rules: Record<string, unknown>): string[] {
  if (!Array.isArray(rules.keywords)) {
    return [];
  }
  return rules.keywords
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim());
}

function readMaxAttempts(rules: Record<string, unknown>): number | null {
  const value = rules.maxAttempts;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function lastContactContent(messages: ReplyContext['messages']): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].sender === 'contact') {
      return messages[index].content;
    }
  }
  return '';
}

// Respuestas del bot desde el último mensaje de un agente. No hay señal de
// cambio de tema ni de resolución: si el contacto sigue en la conversación,
// esos intentos cuentan como no resueltos.
function botAttemptsSinceHuman(messages: ReplyContext['messages']): number {
  let count = 0;
  for (const message of messages) {
    if (message.sender === 'human') {
      count = 0;
      continue;
    }
    if (message.sender === 'bot') {
      count += 1;
    }
  }
  return count;
}

function decidePreemptiveEscalation(
  messages: ReplyContext['messages'],
  rulesValue: unknown,
): GenerateReplyResult | null {
  const rules = asRules(rulesValue);
  const haystack = lastContactContent(messages).toLowerCase();
  for (const keyword of readKeywords(rules)) {
    if (haystack.includes(keyword.toLowerCase())) {
      return { escalate: true, reason: `palabra_clave:${keyword}` };
    }
  }
  const maxAttempts = readMaxAttempts(rules);
  if (maxAttempts !== null && botAttemptsSinceHuman(messages) > maxAttempts) {
    return { escalate: true, reason: 'max_attempts' };
  }
  return null;
}

function buildTranscript(messages: ReplyContext['messages']): Transcript {
  const humanLines: string[] = [];
  const transcript: TextMessage[] = [];
  let humanIntervened = false;

  for (const message of messages) {
    if (message.sender === 'human') {
      humanIntervened = true;
      const text = message.content.trim();
      if (text) {
        humanLines.push(text);
      }
      continue;
    }
    const content = [mediaTranscriptLabel(message.contentType), message.content.trim()]
      .filter(Boolean)
      .join(' ');
    if (!content) {
      continue;
    }
    const role = message.sender === 'contact' ? 'user' : 'assistant';
    const previous = transcript[transcript.length - 1];
    if (previous && previous.role === role) {
      previous.content = `${previous.content}\n${content}`;
    } else {
      transcript.push({ role, content });
    }
  }

  if (transcript.length === 0) {
    transcript.push({ role: 'user', content: '(sin mensajes del contacto)' });
  } else if (transcript[0].role === 'assistant') {
    transcript.unshift({ role: 'user', content: '(inicio de la conversación)' });
  }

  return { messages: transcript, humanIntervened, humanLines };
}

function contactLine(name: string, externalId: string | null): string {
  const trimmed = name.trim();
  if (trimmed && externalId && trimmed !== externalId) {
    return `Contacto: ${trimmed} (${externalId})`;
  }
  return `Contacto: ${trimmed || externalId || 'sin identificar'}`;
}

function readOptionalString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim().slice(0, maxLength);
}

function readAssistantSettings(value: unknown): {
  nombreAsistente: string;
  tono: 'cercano' | 'formal' | null;
  trato: 'vos' | 'tu' | 'usted' | null;
  derivarCuando: string[];
  derivarOtros: string;
} {
  const raw = asRules(value);
  const tono = raw.tono === 'cercano' || raw.tono === 'formal' ? raw.tono : null;
  const trato =
    raw.trato === 'vos' || raw.trato === 'tu' || raw.trato === 'usted' ? raw.trato : null;
  let derivarCuando: string[];
  if (!Object.prototype.hasOwnProperty.call(raw, 'derivarCuando')) {
    derivarCuando = [...DEFAULT_DERIVAR_CUANDO];
  } else if (Array.isArray(raw.derivarCuando)) {
    derivarCuando = raw.derivarCuando.filter(
      (item): item is string => typeof item === 'string' && item in DERIVAR_CUANDO_LABELS,
    );
  } else {
    derivarCuando = [...DEFAULT_DERIVAR_CUANDO];
  }
  return {
    nombreAsistente: readOptionalString(raw.nombreAsistente, 60),
    tono,
    trato,
    derivarCuando,
    derivarOtros: readOptionalString(raw.derivarOtros, 500),
  };
}

function formatBusinessInfo(value: unknown): string {
  const raw = asRules(value);
  const lines: string[] = [];
  for (const { key, label } of BUSINESS_INFO_LABELS) {
    const text = readOptionalString(raw[key], 2000);
    if (text) {
      lines.push(`${label}: ${text}`);
    }
  }
  return lines.join('\n');
}

function formatDerivarRules(settings: ReturnType<typeof readAssistantSettings>): string {
  const lines: string[] = [
    'Reglas de derivación: usá la herramienta derivar_a_persona cuando:',
  ];
  for (const key of settings.derivarCuando) {
    const label = DERIVAR_CUANDO_LABELS[key];
    if (label) {
      lines.push(`- ${label}`);
    }
  }
  if (settings.derivarOtros) {
    lines.push(`- ${settings.derivarOtros}`);
  }
  return lines.join('\n');
}

const CHANNEL_NAMES: Record<string, string> = {
  whatsapp: 'WhatsApp',
  email: 'email',
  webchat: 'el chat de la web',
  telegram: 'Telegram',
  mercadolibre: 'Mercado Libre',
};

function buildIdentityBlock(
  context: ReplyContext,
  settings: ReturnType<typeof readAssistantSettings>,
): string {
  const nombre = settings.nombreAsistente || 'el asistente virtual';
  const tenantName = context.tenantName.trim() || 'la empresa';
  const lines: string[] = [
    `Sos ${nombre} de ${tenantName}. Respondés mensajes de clientes por ${CHANNEL_NAMES[context.channelType] ?? context.channelType}.`,
  ];
  if (settings.tono === 'cercano') {
    lines.push('Hablás de forma cálida y breve.');
  } else if (settings.tono === 'formal') {
    lines.push('Hablás de forma cordial y profesional.');
  }
  if (settings.trato === 'vos') {
    lines.push('Tratás al cliente de vos.');
  } else if (settings.trato === 'tu') {
    lines.push('Tratás al cliente de tú.');
  } else if (settings.trato === 'usted') {
    lines.push('Tratás al cliente de usted.');
  }
  lines.push(
    'Respondé corto, como en un chat. No inventes precios, stock, horarios ni políticas: ' +
      'si no está en la información de abajo, decí que lo consultás con el equipo.',
  );
  return lines.join(' ');
}

/** Reglas propias de cada canal que, si no se cumplen, el canal rechaza o sanciona. */
export function channelRulesFor(channelType: string): string | null {
  if (channelType === 'mercadolibre') {
    return [
      'Reglas de Mercado Libre (obligatorias):',
      '- La primera línea de cada pregunta dice de qué publicación es, con precio y stock: usalos.',
      '- No pases teléfonos, emails, direcciones web, redes ni WhatsApp, ni invites a comprar por',
      '  fuera de Mercado Libre: Mercado Libre bloquea la respuesta y sanciona la cuenta.',
      '- Si la consulta necesita hablarse por otro medio, derivá a una persona.',
      '- Respuestas a preguntas: hasta 2000 caracteres. Mensajes de una compra: breves, idealmente',
      '  menos de 350 caracteres.',
    ].join('\n');
  }
  return null;
}

function buildSystemPrompt(
  context: ReplyContext,
  transcript: Transcript,
  tools: ToolDefinition[],
): string {
  const settings = readAssistantSettings(context.assistantSettings);
  const parts: string[] = [buildIdentityBlock(context, settings)];

  const business = formatBusinessInfo(context.businessInfo);
  if (business) {
    parts.push(`Sobre el negocio:\n${business}`);
  }

  const knowledge = formatKnowledgeBase(context.knowledgeBase);
  if (knowledge) {
    parts.push(`Preguntas frecuentes:\n${knowledge}`);
  }

  const prompt = context.systemPrompt.trim();
  if (prompt) {
    parts.push(`Instrucciones adicionales:\n${prompt}`);
  }

  const channelRules = channelRulesFor(context.channelType);
  if (channelRules) {
    parts.push(channelRules);
  }

  parts.push(formatDerivarRules(settings));
  parts.push(contactLine(context.contactName, context.contactExternalId));
  if (context.customerHistory) {
    parts.push(context.customerHistory);
  }

  if (transcript.humanIntervened) {
    const detail =
      transcript.humanLines.length > 0
        ? `\n${transcript.humanLines.map((line) => `- ${line}`).join('\n')}`
        : '';
    parts.push(`Nota: un agente humano ya intervino en esta conversación.${detail}`);
  }

  const hasActionTools = tools.some((tool) => tool.name !== DERIVAR_TOOL_NAME);
  if (hasActionTools) {
    parts.push(
      `Podés ejecutar acciones con las herramientas disponibles. Usalas solo cuando el cliente lo pidió ` +
        `o lo confirmó, y contale el resultado. Si una herramienta falla, no inventes el resultado: ` +
        `explicale el problema al cliente.\n${currentDateLine()}`,
    );
  } else if (tools.length > 0) {
    parts.push(currentDateLine());
  }

  return parts.join('\n\n');
}

/** Hora de Argentina: es la que usa el cliente cuando dice "mañana a las 10" o "¿están abiertos?". */
function currentDateLine(now = new Date()): string {
  const local = new Intl.DateTimeFormat('es-AR', {
    timeZone: 'America/Argentina/Cordoba',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  return `Fecha y hora actual en Argentina (UTC-3): ${local}.`;
}

function canOfferHandoff(autonomyLevel: AgentAutonomyLevel): boolean {
  return autonomyLevel === 'auto_resolve' || autonomyLevel === 'requires_approval';
}

function buildOfferedTools(context: ReplyContext): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  if (canOfferHandoff(context.autonomyLevel)) {
    tools.push(DERIVAR_TOOL);
  }
  // Doble guarda: aunque el contexto traiga acciones, solo un perfil auto_resolve las usa.
  if (context.autonomyLevel === 'auto_resolve' && context.actionsEnabled) {
    tools.push(...buildTools(context.enabledBuiltInActions, context.customActions));
  }
  return tools;
}

function parseHandoffToolInput(input: unknown): {
  reason: string;
  handoffMessage?: string;
} {
  const raw =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const motivo = readOptionalString(raw.motivo, 120) || 'sin_motivo';
  const mensaje = readOptionalString(raw.mensaje_al_cliente, 2000);
  return {
    reason: `derivado_ia:${motivo}`,
    ...(mensaje ? { handoffMessage: mensaje } : {}),
  };
}

async function loadDefaultContext(conversationId: string): Promise<ReplyContext> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: {
      contact: true,
      channel: true,
      tenant: { select: { name: true, businessInfo: true } },
    },
  });
  if (!conversation) {
    throw new Error(`Conversación no encontrada: ${conversationId}`);
  }

  const [latestMessages, agentProfile, customerHistory] = await Promise.all([
    prisma.message.findMany({
      where: { conversationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MAX_HISTORY,
    }),
    conversation.agentProfileId
      ? prisma.agentProfile.findFirst({
          where: { id: conversation.agentProfileId, tenantId: conversation.tenantId },
        })
      : Promise.resolve(null),
    // Si falla, la IA responde igual: el historial ayuda, no es imprescindible.
    customerHistoryForAi(conversation.tenantId, conversation.contactId).catch(() => null),
  ]);

  // Las acciones solo existen para perfiles que resuelven solos: con aprobación o escalada
  // fija el modelo no recibe herramientas de acción (sí puede recibir derivar_a_persona).
  const actionsActive =
    agentProfile !== null && agentProfile.autonomyLevel === 'auto_resolve' && agentProfile.actionsEnabled;
  const customActions: CustomActionSummary[] = actionsActive
    ? (
        await prisma.customAction.findMany({
          where: { tenantId: conversation.tenantId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      ).map((action) => ({
        name: action.name,
        description: action.description,
        paramsSchema: action.paramsSchema,
      }))
    : [];

  return {
    hasAiConfig: agentProfile !== null,
    tenantId: conversation.tenantId,
    tenantName: conversation.tenant.name,
    contactId: conversation.contactId,
    actionsEnabled: actionsActive,
    enabledBuiltInActions:
      actionsActive && Array.isArray(agentProfile.enabledBuiltInActions)
        ? agentProfile.enabledBuiltInActions.filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
    customActions,
    autonomyLevel: agentProfile?.autonomyLevel ?? 'auto_resolve',
    systemPrompt: agentProfile?.systemPrompt ?? '',
    knowledgeBase: agentProfile?.knowledgeBase ?? {},
    escalationRules: agentProfile?.escalationRules ?? {},
    businessInfo: conversation.tenant.businessInfo ?? {},
    assistantSettings: agentProfile?.assistantSettings ?? {},
    messages: latestMessages
      .slice()
      .reverse()
      .map((message) => ({
        sender: message.sender,
        content: message.content,
        contentType: message.contentType,
      })),
    channelType: conversation.channel.type,
    contactName: conversation.contact.name,
    contactExternalId: conversation.contact.externalId,
    customerHistory,
  };
}

async function completeWithClaude(request: ModelRequest): Promise<ModelResponse> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY no está definida');
  }
  const client = new Anthropic({
    apiKey,
    timeout: REQUEST_TIMEOUT_MS,
    maxRetries: 0,
  });
  const hasTools = request.tools !== undefined && request.tools.length > 0;
  const response = await client.messages.create({
    model: request.model,
    max_tokens: 1024,
    system: request.system,
    messages: request.messages,
    ...(hasTools
      ? {
          tools: request.tools,
          // Una acción por vuelta: más fácil de acotar y de auditar.
          tool_choice: { type: 'auto' as const, disable_parallel_tool_use: true },
        }
      : {}),
  });
  const content: ModelContentBlock[] = [];
  for (const block of response.content) {
    if (block.type === 'text') {
      content.push({ type: 'text', text: block.text });
    } else if (block.type === 'tool_use') {
      content.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input });
    }
  }
  return {
    stopReason: response.stop_reason === 'tool_use' ? 'tool_use' : 'end_turn',
    content,
  };
}

function completeForProvider(provider: Exclude<AiProvider, 'anthropic'>) {
  return async (request: ModelRequest): Promise<ModelResponse> => {
    const apiKey = getProviderApiKey(provider)?.trim();
    const envName =
      provider === 'gemini'
        ? 'GEMINI_API_KEY'
        : provider === 'groq'
          ? 'GROQ_API_KEY'
          : 'OPENROUTER_API_KEY';
    if (!apiKey) {
      throw new Error(`${envName} no está definida`);
    }
    return completeWithOpenAICompatible(openAICompatibleConfig(provider, apiKey), request);
  };
}

/** Elige la función `complete` según `AI_PROVIDER` (anthropic por defecto). */
export function resolveDefaultCompletion(): (
  request: ModelRequest,
) => Promise<ModelResponse> {
  warnTrialAiProviderOnce();
  const provider = getAiProvider();
  if (provider === 'anthropic') {
    return completeWithClaude;
  }
  return completeForProvider(provider);
}

function normalizeResponse(response: string | ModelResponse): ModelResponse {
  if (typeof response === 'string') {
    return { stopReason: 'end_turn', content: [{ type: 'text', text: response }] };
  }
  return response;
}

function responseText(response: ModelResponse): string {
  return response.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();
}

const MAX_TOOL_RESULT_CHARS = 8_000;

async function runToolUse(
  block: Extract<ModelContentBlock, { type: 'tool_use' }>,
  offered: Set<string>,
  executeAction: ExecuteAction,
  ctx: ActionContext,
): Promise<ModelInputBlock> {
  const failure = (message: string): ModelInputBlock => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content: JSON.stringify({ ok: false, error: message }),
    is_error: true,
  });

  // El modelo solo puede usar lo que se le ofreció: un nombre inventado o una
  // acción deshabilitada para este perfil no se ejecuta.
  if (!offered.has(block.name)) {
    return failure(`La herramienta ${block.name} no está disponible.`);
  }
  const input =
    typeof block.input === 'object' && block.input !== null && !Array.isArray(block.input)
      ? (block.input as Record<string, unknown>)
      : {};
  try {
    const result = await executeAction(block.name, input, ctx);
    return {
      type: 'tool_result',
      tool_use_id: block.id,
      content: JSON.stringify(result).slice(0, MAX_TOOL_RESULT_CHARS),
      ...(result.ok === false ? { is_error: true } : {}),
    };
  } catch (error) {
    console.error(`Falló la acción ${block.name} pedida por la IA`, error);
    return failure('La acción falló por un error interno.');
  }
}

export async function generateReply(
  conversationId: string,
  options: GenerateReplyOptions = {},
): Promise<GenerateReplyResult> {
  const loadContext = options.loadContext ?? loadDefaultContext;
  const context = await loadContext(conversationId);
  if (!context.hasAiConfig) {
    return { escalate: true, reason: 'sin_configuracion_ia' };
  }
  if (context.autonomyLevel === 'always_escalate') {
    return { escalate: true, reason: 'autonomia_manual' };
  }

  const escalation = decidePreemptiveEscalation(context.messages, context.escalationRules);
  if (escalation) {
    return escalation;
  }

  // Archivos sin texto: el modelo no los puede ver ni escuchar, así que no se le pregunta.
  const media = decideMediaReply(
    context.messages,
    readAssistantSettings(context.assistantSettings).trato,
  );
  if (media) {
    return 'reply' in media && context.autonomyLevel === 'requires_approval'
      ? { requiresApproval: true, reply: media.reply }
      : media;
  }

  // Para casos complejos se puede usar un modelo más potente, por ejemplo:
  // const model = 'claude-sonnet-5-5';
  // Con proveedor gratis (gemini/groq/openrouter) el default no es un id claude-*.
  const model = options.model ?? resolveDefaultModel();
  const transcript = buildTranscript(context.messages);
  const complete = options.complete ?? resolveDefaultCompletion();
  const executeAction = options.executeAction ?? executeActionDefault;

  const tools = buildOfferedTools(context);
  const offered = new Set(tools.map((tool) => tool.name));
  const system = buildSystemPrompt(context, transcript, tools);
  const actionContext: ActionContext = {
    tenantId: context.tenantId,
    contactId: context.contactId,
    conversationId,
  };

  try {
    const messages: ModelMessage[] = [...transcript.messages];
    let toolTurns = 0;
    let lastText = '';
    let reply = '';

    for (;;) {
      const response = normalizeResponse(
        await complete({
          model,
          system,
          messages: [...messages],
          ...(tools.length > 0 ? { tools } : {}),
        }),
      );
      const text = responseText(response);
      if (text) {
        lastText = text;
      }
      const toolUses = response.content.filter(
        (block): block is Extract<ModelContentBlock, { type: 'tool_use' }> =>
          block.type === 'tool_use',
      );
      if (toolUses.length === 0 || tools.length === 0) {
        reply = text;
        break;
      }

      const handoff = toolUses.find((block) => block.name === DERIVAR_TOOL_NAME);
      if (handoff && offered.has(DERIVAR_TOOL_NAME)) {
        return { escalate: true, ...parseHandoffToolInput(handoff.input) };
      }

      if (toolTurns >= MAX_TOOL_TURNS) {
        if (!lastText) {
          return { escalate: true, reason: 'demasiadas_acciones' };
        }
        reply = lastText;
        break;
      }

      toolTurns += 1;
      messages.push({ role: 'assistant', content: response.content });
      const results: ModelInputBlock[] = [];
      for (const toolUse of toolUses) {
        results.push(await runToolUse(toolUse, offered, executeAction, actionContext));
      }
      messages.push({ role: 'user', content: results });
    }

    reply = reply.trim();
    if (!reply) {
      return { escalate: true, reason: 'error_ia' };
    }
    if (context.autonomyLevel === 'requires_approval') {
      return { requiresApproval: true, reply };
    }
    return { reply };
  } catch (error) {
    console.error(`Error al llamar a la API de IA (${getAiProvider()})`, error);
    return { escalate: true, reason: 'error_ia' };
  }
}

export const AIEngineService = {
  generateReply,
};