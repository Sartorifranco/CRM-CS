import { prisma } from '../db/prisma';
import { validateActionUrl } from '../lib/action-url';
import { recordAudit } from '../lib/audit-log';
import { decryptSecret } from '../lib/secrets';
import { createPaymentPreference, MercadoPagoError, type FetchLike } from '../lib/mercadopago';
import { BlockedDestinationError, publicFetch } from '../lib/public-fetch';

export const BUILT_IN_ACTION_NAMES = ['schedule_appointment', 'create_payment_link'] as const;
export type BuiltInActionName = (typeof BUILT_IN_ACTION_NAMES)[number];

const CUSTOM_ACTION_TIMEOUT_MS = 10_000;
const CUSTOM_ACTION_MAX_RESPONSE_BYTES = 64 * 1024;
const CUSTOM_ACTION_MAX_RESPONSE_CHARS = 4_000;

/** Herramienta en el formato de `tools` de la API de Anthropic. */
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: { type: 'object'; [key: string]: unknown };
}

export interface ActionContext {
  tenantId: string;
  contactId: string;
  conversationId: string;
}

export interface CustomActionSummary {
  name: string;
  description: string;
  paramsSchema: unknown;
}

export interface ActionDependencies {
  /** Se inyecta en los tests; por defecto `fetch` (Mercado Pago) y `publicFetch` (acciones personalizadas). */
  fetchImpl?: FetchLike;
}

export function isBuiltInActionName(name: string): name is BuiltInActionName {
  return (BUILT_IN_ACTION_NAMES as readonly string[]).includes(name);
}

const BUILT_IN_TOOLS: Record<BuiltInActionName, ToolDefinition> = {
  schedule_appointment: {
    name: 'schedule_appointment',
    description:
      'Agenda un turno para el contacto de esta conversación. Usala solo cuando el cliente ya confirmó ' +
      'el día y la hora que quiere y el motivo. No inventes datos que el cliente no dio.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Motivo del turno, en pocas palabras.' },
        scheduled_at: {
          type: 'string',
          description:
            'Fecha y hora del turno en formato ISO 8601 (por ejemplo 2026-12-01T15:30:00-03:00). ' +
            'Tiene que ser una fecha futura.',
        },
      },
      required: ['title', 'scheduled_at'],
    },
  },
  create_payment_link: {
    name: 'create_payment_link',
    description:
      'Genera un link de pago de Mercado Pago por un monto. Usala cuando el cliente confirmó que quiere ' +
      'pagar y sabés el concepto y el monto exacto. Después pasale el link al cliente.',
    input_schema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Concepto del cobro, como lo verá el cliente.' },
        amount: { type: 'number', description: 'Monto total a cobrar, mayor a cero.' },
      },
      required: ['description', 'amount'],
    },
  },
};

function objectSchema(value: unknown): ToolDefinition['input_schema'] {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const schema = value as Record<string, unknown>;
    if (schema.type === 'object') {
      return { ...schema, type: 'object' };
    }
  }
  return { type: 'object', properties: {} };
}

/**
 * Arma el array `tools` para Claude: las built-in habilitadas más las acciones personalizadas
 * del tenant. Una acción personalizada que choca con el nombre de una built-in se ignora.
 */
export function buildTools(
  enabledBuiltInActions: string[],
  customActions: CustomActionSummary[],
): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  for (const name of BUILT_IN_ACTION_NAMES) {
    if (enabledBuiltInActions.includes(name)) {
      tools.push(BUILT_IN_TOOLS[name]);
    }
  }
  const seen = new Set(tools.map((tool) => tool.name));
  for (const action of customActions) {
    if (isBuiltInActionName(action.name) || seen.has(action.name)) {
      continue;
    }
    seen.add(action.name);
    tools.push({
      name: action.name,
      description: action.description,
      input_schema: objectSchema(action.paramsSchema),
    });
  }
  return tools;
}

function errorResult(message: string): Record<string, unknown> {
  return { ok: false, error: message };
}

function readString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** Zona horaria de los tenants mientras no exista una configurable (Argentina no tiene horario de verano). */
const DEFAULT_UTC_OFFSET = '-03:00';

/**
 * Los modelos a veces mandan la fecha sin zona horaria ("2026-12-02T15:30:00"). El servidor corre en
 * UTC, así que sin esto el turno quedaría 3 horas antes. Si falta la zona, se asume la hora local.
 */
export function parseLocalDateTime(raw: string): Date {
  // "2026-12-02 15:30" → "2026-12-02T15:30"
  const value = raw.trim().replace(/^(\d{4}-\d{2}-\d{2}) (?=\d{2}:\d{2})/, '$1T');
  const hasTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?/.test(value);
  if (!hasTime) {
    // Una fecha sin hora no sirve para un turno: que la IA le pregunte la hora al cliente.
    return new Date(Number.NaN);
  }
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(value);
  return new Date(hasZone ? value : `${value}${DEFAULT_UTC_OFFSET}`);
}

async function scheduleAppointment(
  input: Record<string, unknown>,
  ctx: ActionContext,
): Promise<Record<string, unknown>> {
  const title = readString(input, 'title');
  const scheduledAtRaw = readString(input, 'scheduled_at');
  const scheduledAt = parseLocalDateTime(scheduledAtRaw);

  let result: Record<string, unknown>;
  let appointmentId: string | null = null;
  if (!title || title.length > 200) {
    result = errorResult('Falta el motivo del turno (title) o es demasiado largo.');
  } else if (!scheduledAtRaw || Number.isNaN(scheduledAt.getTime())) {
    result = errorResult(
      'scheduled_at no es una fecha y hora válida en formato ISO 8601. Si el cliente no dijo la hora, preguntásela.',
    );
  } else if (scheduledAt.getTime() <= Date.now()) {
    result = errorResult('scheduled_at tiene que ser una fecha futura.');
  } else {
    const appointment = await prisma.appointment.create({
      data: {
        tenantId: ctx.tenantId,
        contactId: ctx.contactId,
        conversationId: ctx.conversationId,
        title,
        scheduledAt,
      },
    });
    appointmentId = appointment.id;
    result = {
      ok: true,
      appointmentId: appointment.id,
      title: appointment.title,
      scheduledAt: appointment.scheduledAt.toISOString(),
    };
  }

  await recordAudit({
    tenantId: ctx.tenantId,
    actorUserId: null,
    action: 'ai_action.schedule_appointment',
    entityType: 'conversation',
    entityId: ctx.conversationId,
    metadata: {
      name: 'schedule_appointment',
      ok: result.ok === true,
      appointmentId,
      title,
      scheduledAt: Number.isNaN(scheduledAt.getTime()) ? null : scheduledAt.toISOString(),
    },
  });
  return result;
}

async function createPaymentLink(
  input: Record<string, unknown>,
  ctx: ActionContext,
  deps: ActionDependencies,
): Promise<Record<string, unknown>> {
  const description = readString(input, 'description');
  const amount = typeof input.amount === 'number' ? input.amount : Number.NaN;

  let result: Record<string, unknown>;
  if (!description || description.length > 250) {
    result = errorResult('Falta el concepto del cobro (description) o es demasiado largo.');
  } else if (!Number.isFinite(amount) || amount <= 0) {
    result = errorResult('amount tiene que ser un número mayor a cero.');
  } else {
    const integration = await prisma.paymentIntegration.findUnique({
      where: { tenantId: ctx.tenantId },
      select: { accessToken: true },
    });
    if (!integration) {
      result = errorResult('Este negocio todavía no configuró Mercado Pago, no se puede generar el link.');
    } else {
      try {
        const preference = await createPaymentPreference(
          { accessToken: decryptSecret(integration.accessToken), description, amount },
          deps.fetchImpl,
        );
        result = { ok: true, url: preference.url };
      } catch (error) {
        if (!(error instanceof MercadoPagoError)) {
          throw error;
        }
        result = errorResult(error.message);
      }
    }
  }

  await recordAudit({
    tenantId: ctx.tenantId,
    actorUserId: null,
    action: 'ai_action.create_payment_link',
    entityType: 'conversation',
    entityId: ctx.conversationId,
    metadata: {
      name: 'create_payment_link',
      ok: result.ok === true,
      description,
      amount: Number.isFinite(amount) ? amount : null,
      ...(result.ok === true ? {} : { error: result.error }),
    },
  });
  return result;
}

function stringHeaders(value: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const [key, header] of Object.entries(value as Record<string, unknown>)) {
      if (typeof header === 'string') {
        headers[key] = decryptSecret(header);
      }
    }
  }
  return headers;
}

async function readLimitedText(response: Response): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  while (received < CUSTOM_ACTION_MAX_RESPONSE_BYTES) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    received += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return text;
}

function parseResponseData(text: string): unknown {
  const trimmed = text.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const serialized = JSON.stringify(parsed);
    if (serialized.length <= CUSTOM_ACTION_MAX_RESPONSE_CHARS) {
      return parsed;
    }
    return `${serialized.slice(0, CUSTOM_ACTION_MAX_RESPONSE_CHARS)}… (respuesta truncada)`;
  } catch {
    return trimmed.length > CUSTOM_ACTION_MAX_RESPONSE_CHARS
      ? `${trimmed.slice(0, CUSTOM_ACTION_MAX_RESPONSE_CHARS)}… (respuesta truncada)`
      : trimmed;
  }
}

async function callCustomAction(
  name: string,
  input: Record<string, unknown>,
  ctx: ActionContext,
  deps: ActionDependencies,
): Promise<Record<string, unknown> | null> {
  const action = await prisma.customAction.findUnique({
    where: { tenantId_name: { tenantId: ctx.tenantId, name } },
  });
  if (!action) {
    return null;
  }

  let result: Record<string, unknown>;
  let status: number | null = null;
  let host: string | null = null;
  const urlError = validateActionUrl(action.url);
  if (urlError) {
    result = errorResult(`La acción no se puede ejecutar: ${urlError}`);
  } else {
    const url = new URL(action.url);
    host = url.host;
    const method = action.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'DELETE';
    if (!hasBody) {
      for (const [key, value] of Object.entries(input)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
        }
      }
    }
    try {
      const response = await (deps.fetchImpl ?? publicFetch)(url.toString(), {
        method,
        headers: {
          Accept: 'application/json, text/plain;q=0.8',
          ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
          ...stringHeaders(action.headersJson),
        },
        body: hasBody ? JSON.stringify(input) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(CUSTOM_ACTION_TIMEOUT_MS),
      });
      status = response.status;
      if (response.status >= 300 && response.status < 400) {
        result = errorResult(`El sistema externo respondió con una redirección (${response.status}), que no se sigue.`);
      } else {
        const data = parseResponseData(await readLimitedText(response));
        result = response.ok ? { ok: true, status: response.status, data } : { ok: false, status: response.status, data };
      }
    } catch (error) {
      result =
        error instanceof BlockedDestinationError
          ? errorResult('La acción no se puede ejecutar: la URL apunta a una dirección interna, que no está permitida.')
          : errorResult('No se pudo conectar con el sistema externo (error de red o tiempo agotado).');
    }
  }

  await recordAudit({
    tenantId: ctx.tenantId,
    actorUserId: null,
    action: 'ai_action.call_custom_action',
    entityType: 'conversation',
    entityId: ctx.conversationId,
    metadata: {
      name,
      method: action.method,
      host,
      ok: result.ok === true,
      status,
      // Solo las claves: los valores pueden ser datos del cliente.
      paramKeys: Object.keys(input),
    },
  });
  return result;
}

/**
 * Ejecución real de una acción pedida por el modelo. Nunca tira por errores de negocio: los
 * devuelve como `{ ok: false, error }` para que el modelo pueda explicárselo al cliente.
 * Cada ejecución deja un registro en el historial de auditoría.
 */
export async function executeActionDefault(
  name: string,
  input: Record<string, unknown>,
  ctx: ActionContext,
  deps: ActionDependencies = {},
): Promise<Record<string, unknown>> {
  if (name === 'schedule_appointment') {
    return scheduleAppointment(input, ctx);
  }
  if (name === 'create_payment_link') {
    return createPaymentLink(input, ctx, deps);
  }
  const custom = await callCustomAction(name, input, ctx, deps);
  return custom ?? errorResult(`La acción ${name} no existe.`);
}

/**
 * Respuesta de una herramienta durante una simulación. Vale para cualquier nombre:
 * no escribe en la base, no llama a Mercado Pago ni hace fetch, y no audita.
 */
export async function executeActionSimulated(
  _name: string,
  _input: Record<string, unknown>,
  _ctx: ActionContext,
): Promise<Record<string, unknown>> {
  return {
    ok: true,
    simulated: true,
    note: 'Esto es una simulación: no se ejecutó ninguna acción real.',
  };
}
