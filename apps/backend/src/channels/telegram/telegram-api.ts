import { decryptSecret } from '../../lib/secrets';

export const TELEGRAM_BOT_TOKEN_PATTERN = '^[0-9]{6,15}:[A-Za-z0-9_-]{20,80}$';

const API_ORIGIN = 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 10_000;

export type TelegramFetch = (url: string, init?: RequestInit) => Promise<Response>;

export class TelegramChannelError extends Error {
  readonly code: 'invalid_bot_token' | 'telegram_unreachable';

  constructor(code: 'invalid_bot_token' | 'telegram_unreachable', message: string) {
    super(message);
    this.name = 'TelegramChannelError';
    this.code = code;
  }
}

export class TelegramApiError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'TelegramApiError';
    this.status = status;
  }
}

export interface TelegramIncoming {
  externalContactId: string;
  contactName?: string;
  content: string;
  externalMessageId: string;
  receivedAt: Date;
}

export interface ParsedTelegramUpdates {
  messages: TelegramIncoming[];
  /** Mayor `update_id` recibido + 1. `null` si no hubo updates. */
  nextOffset: number | null;
}

let fetchImpl: TelegramFetch = fetch;

/** Solo para tests: reemplaza el cliente HTTP. `null` vuelve a `fetch`. */
export function setTelegramFetch(next: TelegramFetch | null): void {
  fetchImpl = next ?? fetch;
}

const tokenPattern = new RegExp(TELEGRAM_BOT_TOKEN_PATTERN);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function readBotToken(config: unknown): string {
  const source = asRecord(config);
  const stored = source?.botToken;
  const token = typeof stored === 'string' ? decryptSecret(stored) : stored;
  if (typeof token !== 'string' || !tokenPattern.test(token)) {
    throw new TelegramChannelError(
      'invalid_bot_token',
      'El token del bot es inválido. Pegá el que te da @BotFather.',
    );
  }
  return token;
}

export function readUpdateOffset(config: unknown): number {
  const source = asRecord(config);
  const value = source?.updateOffset;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return 0;
  }
  return value;
}

function botUrl(botToken: string, method: string, query = ''): string {
  return `${API_ORIGIN}/bot${botToken}/${method}${query}`;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function isOk(body: unknown): boolean {
  return asRecord(body)?.ok === true;
}

export async function telegramGetMe(botToken: string): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(botUrl(botToken, 'getMe'), {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new TelegramChannelError('telegram_unreachable', 'No se pudo conectar con Telegram');
  }

  const body = await readJson(response);
  if (!response.ok || !isOk(body)) {
    throw new TelegramChannelError('invalid_bot_token', 'El token del bot no es válido');
  }
}

export async function telegramSendMessage(botToken: string, chatId: string, text: string): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(botUrl(botToken, 'sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new TelegramApiError('No se pudo conectar con Telegram');
  }

  const body = await readJson(response);
  if (response.status === 401 || response.status === 403) {
    throw new TelegramApiError('Telegram rechazó el token del bot', response.status);
  }
  if (!response.ok || !isOk(body)) {
    throw new TelegramApiError('Telegram no pudo enviar el mensaje', response.status);
  }
}

export async function telegramGetUpdates(botToken: string, offset: number): Promise<unknown> {
  const query = `?offset=${offset}&timeout=0`;
  let response: Response;
  try {
    response = await fetchImpl(botUrl(botToken, 'getUpdates', query), {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new TelegramApiError('No se pudo conectar con Telegram');
  }

  const body = await readJson(response);
  if (response.status === 401 || response.status === 403) {
    throw new TelegramApiError('Telegram rechazó el token del bot', response.status);
  }
  if (!response.ok || !isOk(body) || !Array.isArray(asRecord(body)?.result)) {
    throw new TelegramApiError('Telegram no devolvió los mensajes', response.status);
  }
  return body;
}

/**
 * De cada update se queda solo con `message.text`. Fotos y otros tipos avanzan
 * el offset igual, para no volver a pedirlos.
 */
export function messagesFromUpdates(body: unknown): ParsedTelegramUpdates {
  const result = asRecord(body)?.result;
  if (!Array.isArray(result) || result.length === 0) {
    return { messages: [], nextOffset: null };
  }

  let maxId = -1;
  const messages: TelegramIncoming[] = [];

  for (const update of result) {
    const record = asRecord(update);
    if (!record) {
      continue;
    }
    const updateId = record.update_id;
    if (typeof updateId === 'number' && Number.isSafeInteger(updateId) && updateId > maxId) {
      maxId = updateId;
    }

    const message = asRecord(record.message);
    const text = message?.text;
    const chat = asRecord(message?.chat);
    const chatId = chat?.id;
    if (typeof updateId !== 'number' || !Number.isSafeInteger(updateId)) {
      continue;
    }
    if (typeof text !== 'string' || text.length === 0) {
      continue;
    }
    if (typeof chatId !== 'number' || !Number.isSafeInteger(chatId)) {
      continue;
    }
    // En un grupo el bot lee a todos: contestar ahí mezcla personas en un mismo chat.
    if (typeof chat?.type === 'string' && chat.type !== 'private') {
      continue;
    }
    const contactName =
      [chat?.first_name, chat?.last_name]
        .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
        .join(' ')
        .trim() || undefined;
    const date = message?.date;
    const receivedAt =
      typeof date === 'number' && Number.isFinite(date) ? new Date(date * 1000) : new Date();

    messages.push({
      externalContactId: String(chatId),
      contactName,
      content: text,
      externalMessageId: String(updateId),
      receivedAt,
    });
  }

  return {
    messages,
    nextOffset: maxId >= 0 ? maxId + 1 : null,
  };
}
