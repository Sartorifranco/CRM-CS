/**
 * Cliente mínimo de la API de Mercado Libre: OAuth, preguntas de publicaciones y mensajes de
 * postventa. Sin SDK: son pocos endpoints y así se pueden simular en las pruebas.
 *
 * Documentación: https://developers.mercadolibre.com.ar (Autenticación y autorización,
 * Gestiona preguntas y respuestas, Mensajería post venta, Mensajes pendientes).
 */

export const ML_ANSWER_MAX_LENGTH = 2000;
export const ML_POST_SALE_MAX_LENGTH = 350;

export function mlApiBase(): string {
  return (process.env.ML_API_URL?.trim() || 'https://api.mercadolibre.com').replace(/\/+$/, '');
}

/** Pantalla donde el vendedor autoriza a la app. Argentina por defecto (MLA). */
export function mlAuthBase(): string {
  return (process.env.ML_AUTH_URL?.trim() || 'https://auth.mercadolibre.com.ar').replace(/\/+$/, '');
}

export class MercadoLibreApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'MercadoLibreApiError';
  }

  /** El token o la autorización ya no sirven: hay que volver a conectar la cuenta. */
  get isAuthError(): boolean {
    return this.status === 401 || this.code === 'invalid_grant' || this.code === 'invalid_token';
  }
}

export interface MlTokens {
  accessToken: string;
  refreshToken: string;
  /** ms desde epoch */
  expiresAt: number;
  userId: string;
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  token?: string;
  json?: unknown;
  form?: Record<string, string>;
}

const TIMEOUT_MS = 15_000;

function readableError(body: unknown, status: number): { message: string; code: string | null } {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const code = typeof record.error === 'string' ? record.error : null;
  const message =
    (typeof record.message === 'string' && record.message) ||
    (typeof record.error_description === 'string' && record.error_description) ||
    code ||
    `Mercado Libre respondió ${status}`;
  return { message, code };
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(options.form).toString();
  } else if (options.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.json);
  }
  const response = await fetch(`${mlApiBase()}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!response.ok) {
    const { message, code } = readableError(parsed, response.status);
    throw new MercadoLibreApiError(message, response.status, code);
  }
  return parsed as T;
}

function toTokens(body: Record<string, unknown>): MlTokens {
  const accessToken = body.access_token;
  const refreshToken = body.refresh_token;
  const expiresIn = Number(body.expires_in);
  const userId = body.user_id;
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string') {
    throw new MercadoLibreApiError('Mercado Libre no devolvió los permisos completos', 502, null);
  }
  return {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 21_600) * 1000,
    userId: String(userId ?? ''),
  };
}

export function mlAuthorizationUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
  });
  return `${mlAuthBase()}/authorization?${params.toString()}`;
}

export async function mlExchangeCode(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}): Promise<MlTokens> {
  const body = await request<Record<string, unknown>>('/oauth/token', {
    method: 'POST',
    form: {
      grant_type: 'authorization_code',
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
    },
  });
  return toTokens(body);
}

/** El refresh token es de un solo uso: hay que guardar el nuevo que devuelve. */
export async function mlRefreshTokens(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<MlTokens> {
  const body = await request<Record<string, unknown>>('/oauth/token', {
    method: 'POST',
    form: {
      grant_type: 'refresh_token',
      client_id: input.clientId,
      client_secret: input.clientSecret,
      refresh_token: input.refreshToken,
    },
  });
  return toTokens(body);
}

export async function mlGetMe(token: string): Promise<{ id: string; nickname: string }> {
  const body = await request<Record<string, unknown>>('/users/me', { token });
  return { id: String(body.id ?? ''), nickname: typeof body.nickname === 'string' ? body.nickname : '' };
}

export async function mlGetUserNickname(token: string, userId: string): Promise<string | null> {
  try {
    const body = await request<Record<string, unknown>>(`/users/${encodeURIComponent(userId)}`, { token });
    return typeof body.nickname === 'string' && body.nickname ? body.nickname : null;
  } catch {
    return null;
  }
}

export interface MlQuestion {
  id: string;
  text: string;
  itemId: string;
  fromId: string;
  createdAt: Date;
}

function toQuestion(raw: unknown): MlQuestion | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const from = record.from && typeof record.from === 'object' ? (record.from as Record<string, unknown>) : {};
  const id = record.id;
  const text = record.text;
  if ((typeof id !== 'number' && typeof id !== 'string') || typeof text !== 'string' || !text.trim()) {
    return null;
  }
  const created = new Date(String(record.date_created ?? ''));
  return {
    id: String(id),
    text: text.trim(),
    itemId: String(record.item_id ?? ''),
    fromId: String(from.id ?? ''),
    createdAt: Number.isNaN(created.getTime()) ? new Date() : created,
  };
}

/** Preguntas sin responder del vendedor, las más viejas primero. */
export async function mlUnansweredQuestions(
  token: string,
  sellerId: string,
  fromId?: string,
): Promise<MlQuestion[]> {
  const params = new URLSearchParams({
    seller_id: sellerId,
    status: 'UNANSWERED',
    api_version: '4',
    sort_fields: 'date_created',
    sort_types: 'ASC',
    limit: '50',
  });
  if (fromId) {
    params.set('from', fromId);
  }
  const body = await request<{ questions?: unknown[] }>(`/questions/search?${params.toString()}`, { token });
  return (body.questions ?? [])
    .map(toQuestion)
    .filter((question): question is MlQuestion => question !== null && (!fromId || question.fromId === fromId));
}

export async function mlAnswerQuestion(token: string, questionId: string, text: string): Promise<void> {
  await request('/answers', {
    method: 'POST',
    token,
    json: { question_id: Number(questionId), text },
  });
}

export interface MlItemSummary {
  title: string;
  price: number | null;
  currency: string;
  available: number | null;
  permalink: string | null;
}

export async function mlGetItem(token: string, itemId: string): Promise<MlItemSummary | null> {
  if (!itemId) {
    return null;
  }
  try {
    const body = await request<Record<string, unknown>>(
      `/items/${encodeURIComponent(itemId)}?attributes=title,price,currency_id,available_quantity,permalink`,
      { token },
    );
    return {
      title: typeof body.title === 'string' ? body.title : itemId,
      price: typeof body.price === 'number' ? body.price : null,
      currency: typeof body.currency_id === 'string' ? body.currency_id : 'ARS',
      available: typeof body.available_quantity === 'number' ? body.available_quantity : null,
      permalink: typeof body.permalink === 'string' ? body.permalink : null,
    };
  } catch {
    return null;
  }
}

/** Packs (compras) con mensajes del comprador sin leer. */
export async function mlUnreadPacks(token: string): Promise<string[]> {
  const body = await request<{ results?: Array<{ resource?: unknown }> }>(
    '/messages/unread?role=seller&tag=post_sale',
    { token },
  );
  const packs = new Set<string>();
  for (const result of body.results ?? []) {
    const match = /\/packs\/(\d+)/.exec(String(result.resource ?? ''));
    if (match?.[1]) {
      packs.add(match[1]);
    }
  }
  return [...packs];
}

export interface MlPackMessage {
  id: string;
  fromId: string;
  toId: string;
  text: string;
  createdAt: Date;
}

/** Lee los mensajes de una compra; Mercado Libre los marca como leídos. */
export async function mlPackMessages(token: string, packId: string, sellerId: string): Promise<MlPackMessage[]> {
  const body = await request<{ messages?: unknown[] }>(
    `/messages/packs/${encodeURIComponent(packId)}/sellers/${encodeURIComponent(sellerId)}?tag=post_sale&limit=50`,
    { token },
  );
  const messages: MlPackMessage[] = [];
  for (const raw of body.messages ?? []) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const record = raw as Record<string, unknown>;
    const from = (record.from ?? {}) as Record<string, unknown>;
    const to = (record.to ?? {}) as Record<string, unknown>;
    const dates = (record.message_date ?? {}) as Record<string, unknown>;
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    const id = record.id ?? record.message_id;
    if (!text || (typeof id !== 'string' && typeof id !== 'number')) {
      continue;
    }
    const created = new Date(String(dates.created ?? dates.received ?? record.date_created ?? ''));
    messages.push({
      id: String(id),
      fromId: String(from.user_id ?? ''),
      toId: String(to.user_id ?? ''),
      text,
      createdAt: Number.isNaN(created.getTime()) ? new Date() : created,
    });
  }
  return messages;
}

export async function mlSendPackMessage(
  token: string,
  packId: string,
  sellerId: string,
  buyerId: string,
  text: string,
): Promise<void> {
  await request(
    `/messages/packs/${encodeURIComponent(packId)}/sellers/${encodeURIComponent(sellerId)}?tag=post_sale`,
    {
      method: 'POST',
      token,
      json: { from: { user_id: Number(sellerId) }, to: { user_id: Number(buyerId) }, text },
    },
  );
}

/** Corta un texto largo en partes que entren en el límite, sin partir palabras si se puede. */
export function splitForLimit(text: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('. ', limit);
    if (cut < limit * 0.5) {
      cut = rest.lastIndexOf(' ', limit);
    }
    if (cut <= 0) {
      cut = limit;
    } else {
      cut += 1;
    }
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) {
    parts.push(rest);
  }
  return parts;
}
