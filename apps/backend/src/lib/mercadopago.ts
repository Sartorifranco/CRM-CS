const PREFERENCES_URL = 'https://api.mercadopago.com/checkout/preferences';
const PAYMENTS_URL = 'https://api.mercadopago.com/v1/payments';
const PREAPPROVAL_URL = 'https://api.mercadopago.com/preapproval';
const AUTHORIZED_PAYMENTS_SEARCH_URL = 'https://api.mercadopago.com/authorized_payments/search';
const REQUEST_TIMEOUT_MS = 10_000;
const MP_FALLBACK_BACK_URL = 'https://www.mercadopago.com.ar';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type MercadoPagoErrorCode = 'invalid_token' | 'api_error' | 'network_error' | 'invalid_response';

/**
 * Error esperado al hablar con Mercado Pago (token inválido, API caída, etc.).
 * El mensaje es legible para una persona y no incluye el access token.
 */
export class MercadoPagoError extends Error {
  readonly code: MercadoPagoErrorCode;
  readonly status: number | null;

  constructor(code: MercadoPagoErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = 'MercadoPagoError';
    this.code = code;
    this.status = status;
  }
}

export interface CreatePaymentPreferenceParams {
  accessToken: string;
  description: string;
  amount: number;
}

export interface CheckoutPreferenceItem {
  title: string;
  quantity: number;
  unitPrice: number;
}

export interface CreateCheckoutPreferenceParams {
  accessToken: string;
  /** Moneda del pedido (ISO 4217). Sin `currency_id`, Mercado Pago cobra en la moneda de la cuenta. */
  currency: string;
  items: CheckoutPreferenceItem[];
  externalReference: string;
  payer: { name: string; email: string };
  backUrl: string;
  notificationUrl?: string;
  /** Vencimiento del pedido: se manda como expiration_date_to. */
  expiresAt: Date;
}

export interface MercadoPagoPaymentInfo {
  id: string;
  status: string;
  externalReference: string | null;
  transactionAmount: number;
  /** `currency_id` del pago en mayúsculas, o null si Mercado Pago no lo informó. */
  currencyId: string | null;
}

export function normalizeCurrency(value: string): string {
  return value.trim().toUpperCase();
}

function apiMessage(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) {
    return null;
  }
  const record = body as Record<string, unknown>;
  for (const key of ['message', 'error']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim().slice(0, 200);
    }
  }
  return null;
}

async function mpRequest(
  accessToken: string,
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
): Promise<{ status: number; body: unknown }> {
  const token = accessToken.trim();
  if (!token) {
    throw new MercadoPagoError('invalid_token', 'Mercado Pago no está configurado para este tenant.');
  }

  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new MercadoPagoError('network_error', 'No se pudo conectar con Mercado Pago.');
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (response.status === 401 || response.status === 403) {
    throw new MercadoPagoError(
      'invalid_token',
      'Mercado Pago rechazó el access token del tenant (inválido o vencido).',
      response.status,
    );
  }
  if (!response.ok) {
    const detail = apiMessage(body);
    throw new MercadoPagoError(
      'api_error',
      `Mercado Pago respondió con un error (${response.status})${detail ? `: ${detail}` : '.'}`,
      response.status,
    );
  }

  return { status: response.status, body };
}

function parsePaymentInfo(raw: unknown): MercadoPagoPaymentInfo | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const id = record.id;
  const status = record.status;
  if ((typeof id !== 'string' && typeof id !== 'number') || typeof status !== 'string') {
    return null;
  }
  const amount = record.transaction_amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return null;
  }
  const externalReference =
    typeof record.external_reference === 'string' ? record.external_reference : null;
  const currencyId =
    typeof record.currency_id === 'string' && record.currency_id.trim()
      ? normalizeCurrency(record.currency_id)
      : null;
  return {
    id: String(id),
    status,
    externalReference,
    transactionAmount: amount,
    currencyId,
  };
}

/**
 * Crea una preferencia de Checkout Pro con el token del tenant y devuelve la URL de pago.
 * Nunca tira una excepción cruda: todo fallo sale como `MercadoPagoError`.
 * `fetchImpl` se inyecta en los tests.
 */
export async function createPaymentPreference(
  params: CreatePaymentPreferenceParams,
  fetchImpl: FetchLike = fetch,
): Promise<{ url: string }> {
  const accessToken = params.accessToken.trim();
  const description = params.description.trim();
  if (!accessToken) {
    throw new MercadoPagoError('invalid_token', 'Mercado Pago no está configurado para este tenant.');
  }
  if (!description) {
    throw new MercadoPagoError('api_error', 'Falta la descripción del cobro.');
  }
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    throw new MercadoPagoError('api_error', 'El monto del cobro tiene que ser mayor a cero.');
  }

  let response: Response;
  try {
    response = await fetchImpl(PREFERENCES_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ title: description, quantity: 1, unit_price: params.amount }],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new MercadoPagoError('network_error', 'No se pudo conectar con Mercado Pago.');
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (response.status === 401 || response.status === 403) {
    throw new MercadoPagoError(
      'invalid_token',
      'Mercado Pago rechazó el access token del tenant (inválido o vencido).',
      response.status,
    );
  }
  if (!response.ok) {
    const detail = apiMessage(body);
    throw new MercadoPagoError(
      'api_error',
      `Mercado Pago respondió con un error (${response.status})${detail ? `: ${detail}` : '.'}`,
      response.status,
    );
  }

  const initPoint =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>).init_point : undefined;
  if (typeof initPoint !== 'string' || !initPoint) {
    throw new MercadoPagoError(
      'invalid_response',
      'Mercado Pago no devolvió la URL de pago.',
      response.status,
    );
  }
  return { url: initPoint };
}

/**
 * Preferencia de Checkout Pro para un pedido de la tienda (varios ítems, back_urls, vencimiento).
 */
export async function createCheckoutPreference(
  params: CreateCheckoutPreferenceParams,
  fetchImpl: FetchLike = fetch,
): Promise<{ id: string; url: string }> {
  const accessToken = params.accessToken.trim();
  if (!accessToken) {
    throw new MercadoPagoError('invalid_token', 'Mercado Pago no está configurado para este tenant.');
  }
  const currency = normalizeCurrency(params.currency ?? '');
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new MercadoPagoError('api_error', 'Falta la moneda de la preferencia.');
  }
  if (!params.items.length) {
    throw new MercadoPagoError('api_error', 'La preferencia necesita al menos un ítem.');
  }
  for (const item of params.items) {
    if (!item.title.trim() || !Number.isFinite(item.quantity) || item.quantity < 1) {
      throw new MercadoPagoError('api_error', 'Hay un ítem inválido en la preferencia.');
    }
    if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
      throw new MercadoPagoError('api_error', 'Hay un precio inválido en la preferencia.');
    }
  }

  const payload: Record<string, unknown> = {
    items: params.items.map((item) => ({
      title: item.title.trim().slice(0, 256),
      quantity: item.quantity,
      unit_price: item.unitPrice,
      currency_id: currency,
    })),
    external_reference: params.externalReference,
    payer: {
      name: params.payer.name.trim(),
      email: params.payer.email.trim(),
    },
    back_urls: {
      success: params.backUrl,
      pending: params.backUrl,
      failure: params.backUrl,
    },
    // Mercado Pago rechaza auto_return si la URL de vuelta no es https (p. ej. http://<ip>):
    // en ese caso el comprador vuelve con "Volver al sitio" y el pago se confirma igual por sync.
    ...(params.backUrl.startsWith('https://') ? { auto_return: 'approved' } : {}),
    expires: true,
    expiration_date_to: params.expiresAt.toISOString(),
  };
  if (params.notificationUrl) {
    payload.notification_url = params.notificationUrl;
  }

  const { status, body } = await mpRequest(
    accessToken,
    PREFERENCES_URL,
    { method: 'POST', body: JSON.stringify(payload) },
    fetchImpl,
  );

  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
  const id = record?.id;
  const initPoint = record?.init_point;
  if (typeof id !== 'string' || !id || typeof initPoint !== 'string' || !initPoint) {
    throw new MercadoPagoError(
      'invalid_response',
      'Mercado Pago no devolvió la preferencia de pago.',
      status,
    );
  }
  return { id, url: initPoint };
}

/** Consulta un pago por id. */
export async function getPayment(
  accessToken: string,
  paymentId: string,
  fetchImpl: FetchLike = fetch,
): Promise<MercadoPagoPaymentInfo> {
  const id = paymentId.trim();
  if (!id) {
    throw new MercadoPagoError('api_error', 'Falta el id del pago.');
  }

  const { status, body } = await mpRequest(
    accessToken,
    `${PAYMENTS_URL}/${encodeURIComponent(id)}`,
    { method: 'GET' },
    fetchImpl,
  );

  const parsed = parsePaymentInfo(body);
  if (!parsed) {
    throw new MercadoPagoError(
      'invalid_response',
      'Mercado Pago no devolvió un pago válido.',
      status,
    );
  }
  return parsed;
}

export interface CreatePreapprovalParams {
  accessToken: string;
  reason: string;
  externalReference: string;
  payerEmail: string;
  amount: number;
  backUrl: string;
}

export interface PreapprovalInfo {
  id: string;
  initPoint: string | null;
  status: string;
  nextPaymentDate: Date | null;
  amount: number | null;
  externalReference: string | null;
}

export interface AuthorizedPaymentInfo {
  id: string;
  status: string;
  amount: number;
  date: Date | null;
}

/**
 * URL de vuelta tras autorizar la suscripción.
 * Mercado Pago no acepta http: usa PUBLIC_APP_URL solo si es https;
 * si no, MP_SUBSCRIPTION_BACK_URL; si tampoco hay, mercadopago.com.ar.
 */
export function subscriptionBackUrl(): string {
  const publicUrl = (process.env.PUBLIC_APP_URL ?? '').trim().replace(/\/$/, '');
  if (publicUrl.startsWith('https://')) {
    return `${publicUrl}/configuracion?tab=billing`;
  }
  const override = (process.env.MP_SUBSCRIPTION_BACK_URL ?? '').trim();
  if (override.startsWith('https://')) {
    return override;
  }
  return MP_FALLBACK_BACK_URL;
}

export function platformMpAccessToken(): string {
  return (process.env.MP_PLATFORM_ACCESS_TOKEN ?? '').trim();
}

function parsePreapproval(raw: unknown, httpStatus: number): PreapprovalInfo {
  if (typeof raw !== 'object' || raw === null) {
    throw new MercadoPagoError(
      'invalid_response',
      'Mercado Pago no devolvió un preapproval válido.',
      httpStatus,
    );
  }
  const record = raw as Record<string, unknown>;
  const id = record.id;
  if ((typeof id !== 'string' && typeof id !== 'number') || !String(id)) {
    throw new MercadoPagoError(
      'invalid_response',
      'Mercado Pago no devolvió el id del preapproval.',
      httpStatus,
    );
  }
  const status = typeof record.status === 'string' ? record.status : '';
  const initPoint =
    typeof record.init_point === 'string'
      ? record.init_point
      : typeof record.sandbox_init_point === 'string'
        ? record.sandbox_init_point
        : null;
  const nextRaw = record.next_payment_date;
  let nextPaymentDate: Date | null = null;
  if (typeof nextRaw === 'string' && nextRaw) {
    const parsed = new Date(nextRaw);
    if (!Number.isNaN(parsed.getTime())) {
      nextPaymentDate = parsed;
    }
  }
  const auto = record.auto_recurring;
  let amount: number | null = null;
  if (typeof auto === 'object' && auto !== null) {
    const tx = (auto as Record<string, unknown>).transaction_amount;
    if (typeof tx === 'number' && Number.isFinite(tx)) {
      amount = tx;
    }
  }
  const externalReference =
    typeof record.external_reference === 'string' ? record.external_reference : null;

  return {
    id: String(id),
    initPoint,
    status,
    nextPaymentDate,
    amount,
    externalReference,
  };
}

/** Crea un preapproval (suscripción) en la cuenta de la plataforma. */
export async function createPreapproval(
  params: CreatePreapprovalParams,
  fetchImpl: FetchLike = fetch,
): Promise<{ id: string; initPoint: string; status: string }> {
  const accessToken = params.accessToken.trim();
  if (!accessToken) {
    throw new MercadoPagoError('invalid_token', 'Mercado Pago de la plataforma no está configurado.');
  }
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    throw new MercadoPagoError('api_error', 'El monto de la suscripción tiene que ser mayor a cero.');
  }
  const email = params.payerEmail.trim();
  if (!email) {
    throw new MercadoPagoError('api_error', 'Falta el email del pagador.');
  }

  const payload = {
    reason: params.reason.trim() || 'Suscripción Kora',
    external_reference: params.externalReference,
    payer_email: email,
    auto_recurring: {
      frequency: 1,
      frequency_type: 'months',
      transaction_amount: params.amount,
      currency_id: 'ARS',
    },
    back_url: params.backUrl,
    status: 'pending',
  };

  const { status, body } = await mpRequest(
    accessToken,
    PREAPPROVAL_URL,
    { method: 'POST', body: JSON.stringify(payload) },
    fetchImpl,
  );

  const parsed = parsePreapproval(body, status);
  if (!parsed.initPoint) {
    throw new MercadoPagoError(
      'invalid_response',
      'Mercado Pago no devolvió la URL de autorización de la suscripción.',
      status,
    );
  }
  return { id: parsed.id, initPoint: parsed.initPoint, status: parsed.status || 'pending' };
}

export async function getPreapproval(
  accessToken: string,
  preapprovalId: string,
  fetchImpl: FetchLike = fetch,
): Promise<PreapprovalInfo> {
  const id = preapprovalId.trim();
  if (!id) {
    throw new MercadoPagoError('api_error', 'Falta el id del preapproval.');
  }
  const { status, body } = await mpRequest(
    accessToken.trim(),
    `${PREAPPROVAL_URL}/${encodeURIComponent(id)}`,
    { method: 'GET' },
    fetchImpl,
  );
  return parsePreapproval(body, status);
}

export async function updatePreapproval(
  accessToken: string,
  preapprovalId: string,
  update: { amount?: number; status?: string },
  fetchImpl: FetchLike = fetch,
): Promise<PreapprovalInfo> {
  const id = preapprovalId.trim();
  if (!id) {
    throw new MercadoPagoError('api_error', 'Falta el id del preapproval.');
  }
  const payload: Record<string, unknown> = {};
  if (update.amount !== undefined) {
    if (!Number.isFinite(update.amount) || update.amount <= 0) {
      throw new MercadoPagoError('api_error', 'El monto de la suscripción tiene que ser mayor a cero.');
    }
    payload.auto_recurring = {
      transaction_amount: update.amount,
      currency_id: 'ARS',
    };
  }
  if (update.status !== undefined) {
    payload.status = update.status;
  }
  if (Object.keys(payload).length === 0) {
    throw new MercadoPagoError('api_error', 'No hay campos para actualizar el preapproval.');
  }

  const { status, body } = await mpRequest(
    accessToken.trim(),
    `${PREAPPROVAL_URL}/${encodeURIComponent(id)}`,
    { method: 'PUT', body: JSON.stringify(payload) },
    fetchImpl,
  );
  return parsePreapproval(body, status);
}

/** Pagos autorizados de un preapproval (más reciente primero si la API lo permite). */
export async function searchAuthorizedPayments(
  accessToken: string,
  preapprovalId: string,
  fetchImpl: FetchLike = fetch,
): Promise<AuthorizedPaymentInfo[]> {
  const id = preapprovalId.trim();
  if (!id) {
    throw new MercadoPagoError('api_error', 'Falta el id del preapproval.');
  }
  const url = `${AUTHORIZED_PAYMENTS_SEARCH_URL}?preapproval_id=${encodeURIComponent(id)}`;
  const { status, body } = await mpRequest(accessToken.trim(), url, { method: 'GET' }, fetchImpl);

  if (typeof body !== 'object' || body === null) {
    throw new MercadoPagoError(
      'invalid_response',
      'Mercado Pago no devolvió resultados de authorized_payments.',
      status,
    );
  }
  const results = (body as Record<string, unknown>).results;
  if (!Array.isArray(results)) {
    return [];
  }

  const out: AuthorizedPaymentInfo[] = [];
  for (const raw of results) {
    if (typeof raw !== 'object' || raw === null) continue;
    const record = raw as Record<string, unknown>;
    const paymentId = record.id;
    const paymentStatus = record.status;
    if ((typeof paymentId !== 'string' && typeof paymentId !== 'number') || typeof paymentStatus !== 'string') {
      continue;
    }
    const amountValue =
      typeof record.transaction_amount === 'number' && Number.isFinite(record.transaction_amount)
        ? record.transaction_amount
        : 0;
    let date: Date | null = null;
    for (const key of ['date_created', 'last_modified', 'debit_date', 'payment_date']) {
      const value = record[key];
      if (typeof value === 'string' && value) {
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) {
          date = parsed;
          break;
        }
      }
    }
    out.push({
      id: String(paymentId),
      status: paymentStatus,
      amount: amountValue,
      date,
    });
  }
  return out;
}

/** Busca pagos por external_reference (id del pedido). */
export async function searchPaymentsByExternalReference(
  accessToken: string,
  externalReference: string,
  fetchImpl: FetchLike = fetch,
): Promise<MercadoPagoPaymentInfo[]> {
  const ref = externalReference.trim();
  if (!ref) {
    throw new MercadoPagoError('api_error', 'Falta la referencia externa.');
  }

  const url = `${PAYMENTS_URL}/search?external_reference=${encodeURIComponent(ref)}`;
  const { status, body } = await mpRequest(accessToken, url, { method: 'GET' }, fetchImpl);

  if (typeof body !== 'object' || body === null) {
    throw new MercadoPagoError(
      'invalid_response',
      'Mercado Pago no devolvió resultados de búsqueda.',
      status,
    );
  }
  const results = (body as Record<string, unknown>).results;
  if (!Array.isArray(results)) {
    return [];
  }

  const out: MercadoPagoPaymentInfo[] = [];
  for (const raw of results) {
    const parsed = parsePaymentInfo(raw);
    if (parsed) out.push(parsed);
  }
  return out;
}
