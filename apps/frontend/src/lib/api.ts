const DEFAULT_API_URL = 'http://localhost:3000'

let getToken: () => string | null = () => null
let getSuperAdminToken: () => string | null = () => null
type SessionRejectedHandler = (rejectedToken: string) => void
let onSessionRejected: SessionRejectedHandler = () => {}
let onSuperAdminSessionRejected: SessionRejectedHandler = () => {}

export class ApiError extends Error {
  readonly status: number | null
  /** Código de error del backend (`error` en el JSON), si vino. */
  readonly code: string | null
  /** Producto involucrado (p. ej. 402 `product_inactive`). */
  readonly product: string | null
  /** Estado del producto en errores de acceso. */
  readonly productStatus: string | null
  /** Cuerpo JSON completo del error (p. ej. `contactId` en un 409 `contact_exists`). */
  readonly body: Record<string, unknown> | null

  constructor(
    message: string,
    status: number | null,
    code: string | null = null,
    product: string | null = null,
    productStatus: string | null = null,
    body: Record<string, unknown> | null = null,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.product = product
    this.productStatus = productStatus
    this.body = body
  }
}

export function setApiTokenGetter(getter: () => string | null): void {
  getToken = getter
}

export function setSuperAdminApiTokenGetter(getter: () => string | null): void {
  getSuperAdminToken = getter
}

/** Se llama cuando el backend rechaza el token (vencido, contraseña cambiada, persona sacada). */
export function setApiSessionRejectedHandler(handler: SessionRejectedHandler): void {
  onSessionRejected = handler
}

export function setSuperAdminApiSessionRejectedHandler(handler: SessionRejectedHandler): void {
  onSuperAdminSessionRejected = handler
}

export function getConfiguredApiUrl(): string {
  const configured = import.meta.env.VITE_API_URL?.trim()
  if (configured) {
    return configured.replace(/\/$/, '')
  }
  // Build de producción sin VITE_API_URL: mismo origen. Nginx reenvía el API.
  if (import.meta.env.PROD) {
    return ''
  }
  return DEFAULT_API_URL
}

// Mismo origen: todo el API va bajo /api y el proxy (Vite en dev, nginx en producción) le saca
// el prefijo antes de mandarlo al backend. Un solo prefijo evita que una ruta nueva del backend
// quede sin proxear, que es lo que pasaba con la lista fija de prefijos.
const SAME_ORIGIN_API_PREFIX = '/api'

function requestBaseUrl(): string {
  if (import.meta.env.DEV) {
    return SAME_ORIGIN_API_PREFIX
  }
  return getConfiguredApiUrl() || SAME_ORIGIN_API_PREFIX
}

function connectionError(): string {
  const base = getConfiguredApiUrl()
  const target = base || (typeof window !== 'undefined' ? window.location.origin : 'el servidor')
  return `No se pudo conectar con el backend en ${target}. Comprobá que esté corriendo.`
}

function looksLikeNetworkFailure(message: string): boolean {
  return /ECONNREFUSED|ENOTFOUND|ECONNRESET|proxy error|socket hang up/i.test(message)
}

async function errorFromResponse(response: Response): Promise<ApiError> {
  const raw = await response.text()
  let message = ''
  let code: string | null = null
  let product: string | null = null
  let productStatus: string | null = null
  let parsedBody: Record<string, unknown> | null = null
  if (raw) {
    try {
      const body = JSON.parse(raw) as {
        message?: unknown
        error?: unknown
        product?: unknown
        status?: unknown
      }
      if (body && typeof body === 'object') {
        parsedBody = body as Record<string, unknown>
      }
      if (typeof body.error === 'string' && body.error.trim()) {
        code = body.error.trim()
      }
      if (typeof body.message === 'string' && body.message.trim()) {
        message = body.message.trim()
      } else if (code) {
        message = code
      }
      if (typeof body.product === 'string' && body.product.trim()) {
        product = body.product.trim()
      }
      if (typeof body.status === 'string' && body.status.trim()) {
        productStatus = body.status.trim()
      }
    } catch {
      message = ''
    }
  }

  if (response.status >= 500 && (!message || looksLikeNetworkFailure(message))) {
    return new ApiError(connectionError(), response.status, code, product, productStatus, parsedBody)
  }

  return new ApiError(
    message || `El servidor respondió con un error (${response.status}).`,
    response.status,
    code,
    product,
    productStatus,
    parsedBody,
  )
}

/** Producto no contratado o inactivo (402 `product_inactive` / 403 `product_not_enabled`). */
export function isProductNotEnabledError(caught: unknown): caught is ApiError {
  return (
    caught instanceof ApiError &&
    (caught.code === 'product_not_enabled' || caught.code === 'product_inactive')
  )
}

/** 402: producto vencido o suspendido. */
export function isProductInactiveError(caught: unknown): caught is ApiError {
  return caught instanceof ApiError && caught.code === 'product_inactive'
}

/** 409: tope del plan (p. ej. productos de e-commerce). */
export function isPlanLimitError(caught: unknown): caught is ApiError {
  return caught instanceof ApiError && caught.code === 'plan_limit'
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  return requestJson<T>(path, init, getToken(), onSessionRejected)
}

export async function superAdminApiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  return requestJson<T>(path, init, getSuperAdminToken(), onSuperAdminSessionRejected)
}

async function requestJson<T>(
  path: string,
  init: RequestInit,
  token: string | null,
  sessionRejected: SessionRejectedHandler,
): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }

  const url = `${requestBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`
  let response: Response
  try {
    // no-store: respuestas con sesión, nunca de caché. Además evita que Chrome frene ~20 s un GET
    // idéntico a otro en curso (bloqueo de caché), p. ej. la barra y una pestaña pidiendo /products.
    response = await fetch(url, { cache: 'no-store', ...init, headers })
  } catch {
    throw new ApiError(connectionError(), null)
  }

  if (!response.ok) {
    const error = await errorFromResponse(response)
    // Solo el 401 `unauthorized` de los ganchos de autenticación; otros 401 (p. ej.
    // `invalid_current_password`) no cierran la sesión.
    if (token && response.status === 401 && error.code === 'unauthorized') {
      sessionRejected(token)
    }
    throw error
  }

  if (response.status === 204) {
    return undefined as T
  }

  try {
    return (await response.json()) as T
  } catch {
    throw new ApiError('La respuesta del backend no es JSON válido.', response.status)
  }
}

export async function requestDevToken(
  tenantId: string,
  userId: string,
): Promise<{ token: string }> {
  const data = await apiFetch<{ token?: unknown }>('/auth/dev-token', {
    method: 'POST',
    body: JSON.stringify({ tenantId, userId }),
  })
  if (!data || typeof data.token !== 'string' || data.token.length === 0) {
    throw new ApiError('El backend no devolvió un token.', null)
  }
  return { token: data.token }
}

export async function requestPasswordReset(email: string): Promise<void> {
  await apiFetch<{ ok?: unknown }>('/auth/forgot-password', {
    method: 'POST',
    body: JSON.stringify({ email }),
  })
  // El backend siempre responde 200 {ok: true}, incluso si el email no existe,
  // para evitar revelar información sobre cuentas existentes.
}

export async function confirmPasswordReset(token: string, newPassword: string): Promise<void> {
  await apiFetch<{ ok?: unknown }>('/auth/reset-password', {
    method: 'POST',
    body: JSON.stringify({ token, newPassword }),
  })
}

export async function disconnectWhatsApp(
  channelId?: string,
): Promise<{ channelId: string; status: string }> {
  return apiFetch<{ channelId: string; status: string }>('/channels/whatsapp/disconnect', {
    method: 'POST',
    body: JSON.stringify(channelId ? { channelId } : {}),
  })
}

export interface MercadoLibreAuthorizeInput {
  channelId?: string
  name?: string
  clientId: string
  clientSecret?: string
  redirectUri: string
}

/** Guarda los datos de la app y devuelve la página de Mercado Libre donde se autoriza la cuenta. */
export function authorizeMercadoLibre(
  body: MercadoLibreAuthorizeInput,
): Promise<{ channelId: string; authUrl: string }> {
  return apiFetch('/channels/mercadolibre/authorize', { method: 'POST', body: JSON.stringify(body) })
}

/** `code`: el código o la dirección entera a la que volvió el navegador. */
export function connectMercadoLibre(
  code: string,
  channelId?: string,
): Promise<{ channelId: string; status: string; nickname: string }> {
  return apiFetch('/channels/mercadolibre/connect', {
    method: 'POST',
    body: JSON.stringify(channelId ? { channelId, code } : { code }),
  })
}

export function disconnectMercadoLibre(channelId: string): Promise<{ channelId: string; status: string }> {
  return apiFetch('/channels/mercadolibre/disconnect', { method: 'POST', body: JSON.stringify({ channelId }) })
}

export interface MercadoLibreDetails {
  id: string
  name: string
  status: Channel['status']
  clientId: string
  redirectUri: string
  hasSecret: boolean
  nickname: string | null
}

export function getMercadoLibreDetails(channelId: string): Promise<MercadoLibreDetails> {
  return apiFetch(`/channels/mercadolibre/${channelId}`)
}

/** Nombre que ve el equipo para distinguir números o cuentas del mismo tipo. */
export async function renameChannel(channelId: string, name: string): Promise<Channel> {
  return apiFetch<Channel>(`/channels/${channelId}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
}

export async function disconnectEmail(): Promise<{ channelId: string; status: string }> {
  return apiFetch<{ channelId: string; status: string }>('/channels/email/disconnect', {
    method: 'POST',
  })
}

export async function testEmailConnection(body: {
  imapHost: string
  imapPort: number
  smtpHost: string
  smtpPort: number
  user: string
  password: string
}): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>('/channels/email/test', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function connectWebChat(body: {
  greeting: string
  accentColor: string
}): Promise<{ channelId: string; status: string; greeting: string; accentColor: string }> {
  return apiFetch('/channels/webchat/connect', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function disconnectWebChat(): Promise<{ channelId: string; status: string }> {
  return apiFetch('/channels/webchat/disconnect', {
    method: 'POST',
  })
}

export async function connectTelegram(
  botToken: string,
): Promise<{ channelId: string; status: string }> {
  return apiFetch('/channels/telegram/connect', {
    method: 'POST',
    body: JSON.stringify({ botToken }),
  })
}

export async function disconnectTelegram(): Promise<{ channelId: string; status: string }> {
  return apiFetch('/channels/telegram/disconnect', {
    method: 'POST',
  })
}

export interface Channel {
  id: string
  type: 'whatsapp' | 'email' | 'webchat' | 'telegram' | 'mercadolibre'
  /** "Ventas", "Administración"… vacío si no tiene. */
  name?: string
  /** Cuenta conectada (apodo de Mercado Libre). */
  account?: string
  status: 'disconnected' | 'pending_qr' | 'connected' | 'error'
  greeting?: string
  accentColor?: string
}

export function getChannels(): Promise<Channel[]> {
  return apiFetch<Channel[]>('/channels')
}

export type BillingProductId = 'crm' | 'ecommerce'

export type BillingProductStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'expired'
  | 'suspended'
  | 'canceled'

export interface BillingPlanLimits {
  agents?: number
  aiConversations?: number
  products?: number
}

export interface BillingPlan {
  id: string
  name: string
  price: number
  limits: BillingPlanLimits
}

export interface BillingPlansProduct {
  product: BillingProductId
  name: string
  plans: BillingPlan[]
}

export interface BillingPlansResponse {
  products: BillingPlansProduct[]
  extraAgentPrice: number
  comboDiscountPercent: number
  trialDays: number
  graceDays: number
}

export interface BillingStatusProduct {
  product: BillingProductId
  status: BillingProductStatus
  plan: string | null
  trialEndsAt: string | null
  graceEndsAt: string | null
  billingExempt: boolean
  limits: BillingPlanLimits
}

export interface BillingSubscriptionItem {
  product: BillingProductId
  plan: string
}

export interface BillingSubscription {
  status: string
  mpStatus: string | null
  amount: number
  items: BillingSubscriptionItem[]
  extraAgents: number
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  initPoint: string | null
}

export interface BillingUsage {
  aiConversationsThisMonth: number
  aiConversationsLimit: number | null
  agents: number
  agentsLimit: number | null
  products: number
  productsLimit: number | null
}

export interface BillingStatus {
  products: BillingStatusProduct[]
  subscription: BillingSubscription | null
  usage: BillingUsage
}

export interface BillingQuoteItem {
  product: BillingProductId
  plan: string
}

export interface BillingQuoteLine {
  product: BillingProductId
  plan: string
  label?: string
  amount: number
}

export interface BillingQuote {
  lines: BillingQuoteLine[]
  subtotal: number
  discount: number
  total: number
}

export interface BillingSubscribeBody {
  items: BillingQuoteItem[]
  extraAgents: number
}

export function getBillingPlans(): Promise<BillingPlansResponse> {
  return apiFetch<BillingPlansResponse>('/billing/plans')
}

export function getBillingStatus(): Promise<BillingStatus> {
  // El backend también lista productos sin plan de cobro (p. ej. `tickets`): acá solo los facturables.
  return apiFetch<BillingStatus>('/billing/status').then((status) => ({
    ...status,
    products: status.products.filter(
      (product) => product.product === 'crm' || product.product === 'ecommerce',
    ),
  }))
}

export function quoteBilling(body: BillingSubscribeBody): Promise<BillingQuote> {
  return apiFetch<BillingQuote>('/billing/quote', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function subscribeBilling(body: BillingSubscribeBody): Promise<{ initPoint: string }> {
  return apiFetch<{ initPoint: string }>('/billing/subscribe', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function changeBilling(body: BillingSubscribeBody): Promise<BillingStatus> {
  return apiFetch<BillingStatus>('/billing/change', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function cancelBilling(): Promise<BillingStatus> {
  return apiFetch<BillingStatus>('/billing/cancel', {
    method: 'POST',
  })
}

export interface MetricsChannelCounts {
  whatsapp: number
  email: number
  webchat: number
  telegram: number
  mercadolibre: number
}

export interface MetricsDay {
  date: string
  total: number
  byChannel: MetricsChannelCounts
}

export interface MetricsSummary {
  days: number
  conversations: {
    new: number
    resolvedByAi: number
    escalated: number
    avgFirstResponseSeconds: number | null
    /** Mediana desde que se deriva hasta que contesta una persona. */
    teamResponseSeconds: number | null
    waitingNow: number
  }
  /** Mismos números del período anterior, para comparar. */
  previous: {
    new: number
    resolvedByAi: number
    teamResponseSeconds: number | null
    wonValue: number
  }
  byDay: MetricsDay[]
  pipeline: {
    openCount: number
    openValue: number
    wonCount: number
    wonValue: number
  }
  tasks: { dueToday: number; overdue: number }
  appointments: { upcoming7Days: number }
}

export function getMetricsSummary(days: 1 | 7 | 30): Promise<MetricsSummary> {
  return apiFetch<MetricsSummary>(`/metrics/summary?days=${days}`)
}

export function getPlatformStatus(): Promise<{ aiConfigured: boolean }> {
  return apiFetch<{ aiConfigured: boolean }>('/platform/status')
}

export type AgentRole = 'customer_service' | 'post_sale' | 'sales_prospecting' | 'custom'

export type AgentAutonomyLevel = 'auto_resolve' | 'requires_approval' | 'always_escalate'

export type BuiltInActionId = 'schedule_appointment' | 'create_payment_link'

export type AssistantTono = 'cercano' | 'formal'

export type AssistantTrato = 'vos' | 'tu' | 'usted'

export type DerivarCuando =
  | 'reclamo'
  | 'pide_persona'
  | 'no_sabe'
  | 'pagos_facturas'
  | 'datos_sensibles'

export interface AssistantSettings {
  nombreAsistente?: string
  tono?: AssistantTono
  trato?: AssistantTrato
  derivarCuando?: DerivarCuando[]
  derivarOtros?: string
}

export interface BusinessInfo {
  rubro?: string
  descripcion?: string
  zona?: string
  horarios?: string
  mediosDePago?: string
  envios?: string
  web?: string
  otros?: string
}

export interface AgentProfile {
  id: string
  name: string
  role: AgentRole
  systemPrompt: string
  knowledgeBase: unknown
  escalationRules: unknown
  assistantSettings?: AssistantSettings | unknown
  autonomyLevel: AgentAutonomyLevel
  actionsEnabled: boolean
  enabledBuiltInActions: BuiltInActionId[]
  isDefault: boolean
  createdAt: string
}

export interface AgentProfileInput {
  name: string
  role: AgentRole
  systemPrompt?: string
  knowledgeBase: Record<string, unknown>
  escalationRules: Record<string, unknown>
  autonomyLevel: AgentAutonomyLevel
  actionsEnabled?: boolean
  enabledBuiltInActions?: BuiltInActionId[]
  assistantSettings?: AssistantSettings
}

export function getBusinessInfo(): Promise<{ businessInfo: BusinessInfo }> {
  return apiFetch<{ businessInfo: BusinessInfo }>('/business-info')
}

export function updateBusinessInfo(
  businessInfo: BusinessInfo,
): Promise<{ businessInfo: BusinessInfo }> {
  return apiFetch<{ businessInfo: BusinessInfo }>('/business-info', {
    method: 'PUT',
    body: JSON.stringify({ businessInfo }),
  })
}

export interface OnboardingState {
  status: 'pending' | 'completed' | string
  step: number
  completedAt: string | null
  canEdit: boolean
  checks: {
    businessInfo: boolean
    channelConnected: boolean
  }
}

export function getOnboarding(): Promise<OnboardingState> {
  return apiFetch<OnboardingState>('/onboarding')
}

export function updateOnboarding(body: {
  step?: 1 | 2 | 3
  status?: 'pending' | 'completed'
}): Promise<OnboardingState> {
  return apiFetch<OnboardingState>('/onboarding', {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function getAgentProfiles(): Promise<AgentProfile[]> {
  return apiFetch<AgentProfile[]>('/agent-profiles')
}

export function createAgentProfile(body: AgentProfileInput): Promise<AgentProfile> {
  return apiFetch<AgentProfile>('/agent-profiles', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function updateAgentProfile(
  id: string,
  body: AgentProfileInput & { isDefault: boolean },
): Promise<AgentProfile> {
  return apiFetch<AgentProfile>(`/agent-profiles/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function deleteAgentProfile(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/agent-profiles/${id}`, {
    method: 'DELETE',
  })
}

export interface SimulatedMessage {
  sender: 'contact' | 'bot'
  content: string
}

export type SimulateAgentResult =
  | { reply: string }
  | { escalate: true; reason: string; handoffMessage?: string }
  | { requiresApproval: true; reply: string }

export function simulateAgentProfile(
  agentProfileId: string,
  messages: SimulatedMessage[],
): Promise<SimulateAgentResult> {
  return apiFetch<SimulateAgentResult>(`/agent-profiles/${agentProfileId}/simulate`, {
    method: 'POST',
    body: JSON.stringify({ messages }),
  })
}

export function assignConversation<T>(conversationId: string, userId: string): Promise<T> {
  return apiFetch<T>(`/conversations/${conversationId}/assignee`, {
    method: 'PUT',
    body: JSON.stringify({ userId }),
  })
}

export function assignConversationAgentProfile<T>(
  conversationId: string,
  agentProfileId: string,
): Promise<T> {
  return apiFetch<T>(`/conversations/${conversationId}/agent-profile`, {
    method: 'PUT',
    body: JSON.stringify({ agentProfileId }),
  })
}

export function discardPendingAiReply(conversationId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/conversations/${conversationId}/pending-reply`, {
    method: 'DELETE',
  })
}

export type CampaignStatus = 'draft' | 'sending' | 'completed'

export type CampaignRecipientStatus = 'pending' | 'sent' | 'failed' | 'unsubscribed'

export interface CampaignCounts {
  pending: number
  sent: number
  failed: number
  unsubscribed: number
}

export interface CampaignSummary {
  id: string
  name: string
  subject: string
  status: CampaignStatus
  createdAt: string
  counts: CampaignCounts
}

export interface CampaignRecipient {
  id: string
  email: string
  name: string | null
  status: CampaignRecipientStatus
  sentAt: string | null
  error: string | null
}

export interface CampaignDetail extends CampaignSummary {
  bodyTemplate: string
  recipients: CampaignRecipient[]
}

export interface CampaignRecipientInput {
  email: string
  name?: string
}

export function getCampaigns(): Promise<CampaignSummary[]> {
  return apiFetch<CampaignSummary[]>('/campaigns')
}

export function getCampaign(id: string): Promise<CampaignDetail> {
  return apiFetch<CampaignDetail>(`/campaigns/${id}`)
}

export function createCampaign(body: {
  name: string
  subject: string
  bodyTemplate: string
}): Promise<CampaignSummary & { bodyTemplate: string }> {
  return apiFetch<CampaignSummary & { bodyTemplate: string }>('/campaigns', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function addCampaignRecipients(
  id: string,
  recipients: CampaignRecipientInput[],
): Promise<{ added: number; ignored: number }> {
  return apiFetch<{ added: number; ignored: number }>(`/campaigns/${id}/recipients`, {
    method: 'POST',
    body: JSON.stringify({ recipients }),
  })
}

export function deleteCampaignRecipient(id: string, recipientId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/campaigns/${id}/recipients/${recipientId}`, {
    method: 'DELETE',
  })
}

export function sendCampaign(id: string): Promise<CampaignSummary> {
  return apiFetch<CampaignSummary>(`/campaigns/${id}/send`, {
    method: 'POST',
  })
}

export type DealStage = 'new' | 'qualifying' | 'proposal' | 'negotiation' | 'won' | 'lost'

export type ContactChannelType = 'whatsapp' | 'email' | 'webchat' | 'telegram' | 'mercadolibre'

export interface DealContact {
  id: string
  name: string
  externalId: string | null
  channelType?: ContactChannelType | null
  phone?: string | null
  email?: string | null
  tags?: Tag[]
  lastMessageAt?: string | null
  createdAt?: string
}

export interface ContactListItem {
  id: string
  name: string
  phone: string | null
  email: string | null
  externalId: string | null
  channelType: ContactChannelType | null
  tags: Tag[]
  lastMessageAt: string | null
  createdAt: string
}

export interface ContactSearchResult {
  items: ContactListItem[]
  nextCursor: string | null
}

export interface ContactDetail extends ContactListItem {
  notes: string | null
  updatedAt: string
  /** Si es la misma persona que otro contacto, el principal. */
  primaryContact: { id: string; name: string } | null
  /** Otros contactos de la misma persona (otro número o canal). */
  linkedContacts: Array<{ id: string; name: string; channelType: ContactChannelType | null; channelName: string }>
  conversations: Array<{
    id: string
    channelType: ContactChannelType
    status: string
    lastMessageAt: string | null
  }>
  deals: Array<{ id: string; title: string; stage: string; value: number }>
  appointments: Array<{
    id: string
    scheduledAt: string
    status: string
    title: string
  }>
  orders: Array<{
    id: string
    number: number
    status: string
    total: string
    currency: string
    createdAt: string
  }>
  tasks: Array<{
    id: string
    title: string
    dueAt: string
    status: string
    conversationId: string | null
    dealId: string | null
  }>
}

export interface ContactInput {
  name: string
  phone?: string
  email?: string
  notes?: string
  tagIds?: string[]
}

export interface ContactUpdate {
  name?: string
  phone?: string
  email?: string
  notes?: string | null
}

export interface ContactImportRow {
  name: string
  phone?: string
  email?: string
  tags?: string[]
}

export interface ContactImportResult {
  created: number
  updated: number
  errors: Array<{ row: number; error: string }>
}

export interface Deal {
  id: string
  title: string
  value: number
  stage: DealStage
  notes: string
  closedAt: string | null
  createdAt: string
  updatedAt: string
  contactId: string
  conversationId: string | null
  assignedUserId: string | null
  contact: DealContact
  assignedUser: { id: string; name: string } | null
}

export interface DealInput {
  contactId: string
  title: string
  value: number
  stage?: DealStage
  conversationId?: string
  notes?: string
}

export interface DealUpdate {
  title?: string
  value?: number
  stage?: DealStage
  notes?: string
  assignedUserId?: string | null
}

export function getContacts(): Promise<DealContact[]> {
  return apiFetch<DealContact[]>('/contacts')
}

export function searchContacts(query: {
  q?: string
  tagId?: string
  limit?: number
  cursor?: string
}): Promise<ContactSearchResult> {
  const params = new URLSearchParams()
  if (query.q) params.set('q', query.q)
  if (query.tagId) params.set('tagId', query.tagId)
  // Siempre mandamos limit para forzar el formato paginado (sin params el API
  // sigue devolviendo el array plano por compatibilidad con los selectores).
  params.set('limit', String(query.limit ?? 50))
  if (query.cursor) params.set('cursor', query.cursor)
  return apiFetch<ContactSearchResult>(`/contacts?${params}`)
}

export function createContact(body: ContactInput): Promise<ContactListItem> {
  return apiFetch<ContactListItem>('/contacts', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function getContact(id: string): Promise<ContactDetail> {
  return apiFetch<ContactDetail>(`/contacts/${id}`)
}

export function updateContact(id: string, body: ContactUpdate): Promise<ContactListItem> {
  return apiFetch<ContactListItem>(`/contacts/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export function setContactTags(id: string, tagIds: string[]): Promise<ContactListItem> {
  return apiFetch<ContactListItem>(`/contacts/${id}/tags`, {
    method: 'PUT',
    body: JSON.stringify({ tagIds }),
  })
}

export function deleteContact(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/contacts/${id}`, {
    method: 'DELETE',
  })
}

export function importContacts(rows: ContactImportRow[]): Promise<ContactImportResult> {
  return apiFetch<ContactImportResult>('/contacts/import', {
    method: 'POST',
    body: JSON.stringify({ rows }),
  })
}

export function addCampaignRecipientsFromContacts(
  id: string,
  body: { tagId?: string; contactIds?: string[] },
): Promise<{ added: number; skipped: number }> {
  return apiFetch<{ added: number; skipped: number }>(
    `/campaigns/${id}/recipients/from-contacts`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  )
}

export function getDeals(query?: { stage?: DealStage; assignedToMe?: boolean }): Promise<Deal[]> {
  const params = new URLSearchParams()
  if (query?.stage) {
    params.set('stage', query.stage)
  }
  if (query?.assignedToMe) {
    params.set('assignedToMe', 'true')
  }
  const qs = params.toString()
  return apiFetch<Deal[]>(`/deals${qs ? `?${qs}` : ''}`)
}

export function createDeal(body: DealInput): Promise<Deal> {
  return apiFetch<Deal>('/deals', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function updateDeal(id: string, body: DealUpdate): Promise<Deal> {
  return apiFetch<Deal>(`/deals/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function deleteDeal(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/deals/${id}`, {
    method: 'DELETE',
  })
}

export interface Tag {
  id: string
  name: string
  color: string
}

export function getTags(): Promise<Tag[]> {
  return apiFetch<Tag[]>('/tags')
}

export function createTag(body: { name: string; color?: string }): Promise<Tag> {
  return apiFetch<Tag>('/tags', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function deleteTag(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/tags/${id}`, {
    method: 'DELETE',
  })
}

export function updateConversationTags<T>(conversationId: string, tagIds: string[]): Promise<T> {
  return apiFetch<T>(`/conversations/${conversationId}/tags`, {
    method: 'PUT',
    body: JSON.stringify({ tagIds }),
  })
}

export type FollowUpTaskStatus = 'pending' | 'done'

export interface FollowUpTask {
  id: string
  title: string
  dueAt: string
  status: FollowUpTaskStatus
  createdAt: string
  conversationId: string | null
  dealId: string | null
  assignedUserId: string | null
  assignedUser: { id: string; name: string } | null
  conversation: {
    id: string
    channel?: { type: ContactChannelType }
    contact: { name: string; externalId: string }
  } | null
  deal: { id: string; title: string } | null
}

export interface FollowUpTaskInput {
  title: string
  dueAt: string
  conversationId?: string
  dealId?: string
  assignedUserId?: string
}

export interface FollowUpTaskUpdate {
  title?: string
  dueAt?: string
  status?: FollowUpTaskStatus
  assignedUserId?: string | null
}

export function getTasks(query?: {
  status?: FollowUpTaskStatus
  assignedToMe?: boolean
  dealId?: string
}): Promise<FollowUpTask[]> {
  const params = new URLSearchParams()
  if (query?.status) {
    params.set('status', query.status)
  }
  if (query?.assignedToMe) {
    params.set('assignedToMe', 'true')
  }
  if (query?.dealId) {
    params.set('dealId', query.dealId)
  }
  const qs = params.toString()
  return apiFetch<FollowUpTask[]>(`/tasks${qs ? `?${qs}` : ''}`)
}

export interface OutboundConversationInput {
  channel: 'whatsapp' | 'email'
  channelId?: string
  to: string
  name?: string
  subject?: string
  content: string
}

export function createOutboundConversation<T>(body: OutboundConversationInput): Promise<T> {
  return apiFetch<T>('/conversations', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export type NotificationType =
  | 'escalated'
  | 'assigned'
  | 'task_due'
  | 'appointment'
  | 'pending_ai'
  | 'quote_accepted'

export interface AppNotification {
  id: string
  type: NotificationType
  title: string
  detail: string
  at: string
  link: string
}

export function getNotifications(): Promise<AppNotification[]> {
  return apiFetch<AppNotification[]>('/notifications')
}

export function createTask(body: FollowUpTaskInput): Promise<FollowUpTask> {
  return apiFetch<FollowUpTask>('/tasks', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function updateTask(id: string, body: FollowUpTaskUpdate): Promise<FollowUpTask> {
  return apiFetch<FollowUpTask>(`/tasks/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function deleteTask(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/tasks/${id}`, {
    method: 'DELETE',
  })
}

export interface AuditLogActor {
  id: string
  name: string
}

export interface AuditLogEntry {
  id: string
  action: string
  entityType: string
  entityId: string
  metadata: Record<string, unknown>
  createdAt: string
  actor: AuditLogActor | null
}

export function getAuditLog(params?: {
  entityType?: string
  entityId?: string
  limit?: number
}): Promise<AuditLogEntry[]> {
  const search = new URLSearchParams()
  if (params?.entityType) {
    search.set('entityType', params.entityType)
  }
  if (params?.entityId) {
    search.set('entityId', params.entityId)
  }
  if (params?.limit) {
    search.set('limit', String(params.limit))
  }
  const qs = search.toString()
  return apiFetch<AuditLogEntry[]>(`/audit-log${qs ? `?${qs}` : ''}`)
}

export type AppointmentStatus = 'scheduled' | 'cancelled' | 'completed'

export interface Appointment {
  id: string
  title: string
  scheduledAt: string
  status: AppointmentStatus
  createdAt: string
  contactId: string
  conversationId: string | null
  contact: {
    id: string
    name: string
    externalId: string | null
    channelType?: ContactChannelType | null
  }
}

export interface AppointmentInput {
  contactId: string
  title: string
  scheduledAt: string
  conversationId?: string
}

export interface AppointmentUpdate {
  title?: string
  scheduledAt?: string
  status?: AppointmentStatus
}

export function getAppointments(query?: {
  status?: AppointmentStatus
  from?: string
  to?: string
}): Promise<Appointment[]> {
  const params = new URLSearchParams()
  if (query?.status) {
    params.set('status', query.status)
  }
  if (query?.from) {
    params.set('from', query.from)
  }
  if (query?.to) {
    params.set('to', query.to)
  }
  const qs = params.toString()
  return apiFetch<Appointment[]>(`/appointments${qs ? `?${qs}` : ''}`)
}

export function createAppointment(body: AppointmentInput): Promise<Appointment> {
  return apiFetch<Appointment>('/appointments', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function updateAppointment(id: string, body: AppointmentUpdate): Promise<Appointment> {
  return apiFetch<Appointment>(`/appointments/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function deleteAppointment(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/appointments/${id}`, {
    method: 'DELETE',
  })
}

export interface PaymentIntegrationStatus {
  configured: boolean
  provider: string
  last4: string | null
}

export function getPaymentIntegration(): Promise<PaymentIntegrationStatus> {
  return apiFetch<PaymentIntegrationStatus>('/payment-integration')
}

export function savePaymentIntegration(accessToken: string): Promise<PaymentIntegrationStatus> {
  return apiFetch<PaymentIntegrationStatus>('/payment-integration', {
    method: 'PUT',
    body: JSON.stringify({ accessToken }),
  })
}

export type CustomActionMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface CustomAction {
  id: string
  name: string
  description: string
  url: string
  method: CustomActionMethod
  /** Solo los nombres: los valores de los headers no salen nunca del backend. */
  headerNames: string[]
  paramsSchema: Record<string, unknown>
  createdAt: string
}

export interface CustomActionInput {
  name: string
  description: string
  url: string
  method: CustomActionMethod
  paramsSchema: Record<string, unknown>
  /** Si se omite al editar, se conservan los headers guardados. */
  headers?: Record<string, string>
}

export function getCustomActions(): Promise<CustomAction[]> {
  return apiFetch<CustomAction[]>('/custom-actions')
}

export function createCustomAction(body: CustomActionInput): Promise<CustomAction> {
  return apiFetch<CustomAction>('/custom-actions', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function updateCustomAction(
  id: string,
  body: Partial<CustomActionInput>,
): Promise<CustomAction> {
  return apiFetch<CustomAction>(`/custom-actions/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function deleteCustomAction(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/custom-actions/${id}`, {
    method: 'DELETE',
  })
}

/** Estado de la suscripción de Mercado Pago (modelo `Subscription`). */
export type SubscriptionStatus = 'pending' | 'authorized' | 'past_due' | 'paused' | 'cancelled'

export type ProductId = 'crm' | 'ecommerce' | 'tickets'

export type ProductStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'expired'
  | 'suspended'
  | 'canceled'

export interface ProductItem {
  id: ProductId
  name: string
  description: string
  available: boolean
  status: ProductStatus | null
  trialEndsAt: string | null
}

export interface SuperAdminTenantProduct {
  product: ProductId
  status: ProductStatus
  plan?: string | null
  trialEndsAt: string | null
  graceEndsAt?: string | null
  billingExempt?: boolean
}

export function getProducts(): Promise<ProductItem[]> {
  return apiFetch<{ products: ProductItem[] }>('/products').then((data) => data.products)
}

export function startProductTrial(id: ProductId): Promise<ProductItem> {
  return apiFetch<ProductItem>(`/products/${id}/trial`, { method: 'POST' })
}

export interface SuperAdminProductUpdate {
  status?: ProductStatus
  trialEndsAt?: string | null
  /** Extiende la prueba N días (solo producto en prueba, vencido o suspendido). */
  extendTrialDays?: number
  /** Bonificado: nunca vence ni se suspende. */
  billingExempt?: boolean
}

export function updateTenantProduct(
  tenantId: string,
  product: ProductId,
  body: SuperAdminProductUpdate,
): Promise<SuperAdminTenantProduct> {
  return superAdminApiFetch<SuperAdminTenantProduct>(
    `/superadmin/tenants/${tenantId}/products/${product}`,
    { method: 'PUT', body: JSON.stringify(body) },
  )
}

export function setTenantProduct(
  tenantId: string,
  product: ProductId,
  status: ProductStatus,
  trialEndsAt?: string | null,
): Promise<SuperAdminTenantProduct> {
  const body: SuperAdminProductUpdate = { status }
  if (trialEndsAt !== undefined) {
    body.trialEndsAt = trialEndsAt
  }
  return updateTenantProduct(tenantId, product, body)
}

export interface SuperAdminTenantSummary {
  id: string
  name: string
  plan: string
  suspended: boolean
  trialEndsAt: string | null
  createdAt: string
  subscriptionStatus: SubscriptionStatus | null
  userCount: number
  conversationCount: number
  products: string[]
}

export interface SuperAdminUser {
  id: string
  name: string
  email: string
  role: 'admin' | 'agent'
}

export interface SuperAdminSubscription {
  status: SubscriptionStatus
  /** Estado del preapproval en Mercado Pago (pending/authorized/paused/cancelled). */
  mpStatus: string | null
  amount: number
  extraAgents: number
  items: { product: string; plan: string }[]
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  payerEmail: string
}

export interface SuperAdminChannel {
  id: string
  type: 'whatsapp' | 'email' | 'webchat' | 'telegram' | 'mercadolibre'
  status: 'disconnected' | 'pending_qr' | 'connected' | 'error'
}

export interface SuperAdminTenantDetail {
  id: string
  name: string
  plan: string
  suspended: boolean
  trialEndsAt: string | null
  createdAt: string
  users: SuperAdminUser[]
  subscription: SuperAdminSubscription | null
  channels: SuperAdminChannel[]
  products: SuperAdminTenantProduct[]
}

export function getSuperAdminTenants(): Promise<SuperAdminTenantSummary[]> {
  return superAdminApiFetch<SuperAdminTenantSummary[]>('/superadmin/tenants')
}

export function getSuperAdminTenant(id: string): Promise<SuperAdminTenantDetail> {
  return superAdminApiFetch<SuperAdminTenantDetail>(`/superadmin/tenants/${id}`)
}

export function setSuperAdminTenantSuspended(
  id: string,
  suspended: boolean,
): Promise<{ id: string; suspended: boolean }> {
  const action = suspended ? 'suspend' : 'unsuspend'
  return superAdminApiFetch<{ id: string; suspended: boolean }>(
    `/superadmin/tenants/${id}/${action}`,
    { method: 'PUT' },
  )
}

// --- Kora E-commerce (tienda) -------------------------------------------------

export type StoreStatus = 'draft' | 'published'
export type StoreProductStatus = 'draft' | 'active' | 'archived'
export type StockAdjustMode = 'set' | 'add'
export type StockMovementReason =
  | 'initial'
  | 'manual_adjustment'
  | 'sale'
  | 'cancellation'
  | 'external_sync'
export type StoreOrderStatus =
  | 'pending_payment'
  | 'paid'
  | 'preparing'
  | 'shipped'
  | 'ready_for_pickup'
  | 'delivered'
  | 'cancelled'
export type StoreShippingMethod = 'pickup' | 'shipping'
export type StoreOrderAdvanceStatus =
  | 'preparing'
  | 'shipped'
  | 'ready_for_pickup'
  | 'delivered'
export type StoreOrderNotifyEvent =
  | 'paid'
  | 'shipped'
  | 'ready_for_pickup'
  | 'delivered'
  | 'cancelled'
export type StoreOrderEventType =
  | 'status_changed'
  | 'notification_sent'
  | 'notification_failed'
export type StoreNotifyChannel = 'email' | 'whatsapp'

export interface Store {
  id: string
  name: string
  slug: string
  currency: string
  contactEmail: string | null
  contactPhone: string | null
  status: StoreStatus
  pickupEnabled: boolean
  pickupAddress: string | null
  shippingEnabled: boolean
  shippingCost: number
  notifyEmail: boolean
  notifyWhatsApp: boolean
  createdAt: string
  updatedAt: string
}

export interface StoreOrderSummary {
  id: string
  number: number
  status: StoreOrderStatus
  createdAt: string
  buyerName: string
  buyerEmail: string
  total: number
  currency: string
  itemCount: number
  shippingMethod: StoreShippingMethod
}

export interface StoreOrderShippingAddress {
  street: string
  city: string
  province: string
  postalCode: string
  notes?: string
}

export interface StoreOrderItem {
  productName: string
  variantLabel: string
  sku: string
  quantity: number
  unitPrice: number
  lineTotal: number
}

export interface StoreOrderEvent {
  id: string
  type: StoreOrderEventType
  status: StoreOrderStatus | null
  notifyEvent: string | null
  channel: StoreNotifyChannel | null
  message: string | null
  actorName: string | null
  createdAt: string
}

export interface StoreOrder {
  id: string
  number: number
  status: StoreOrderStatus
  createdAt: string
  paidAt: string | null
  preparingAt: string | null
  shippedAt: string | null
  readyAt: string | null
  deliveredAt: string | null
  cancelledAt: string | null
  cancelReason: string | null
  trackingCode: string | null
  trackingUrl: string | null
  buyerName: string
  buyerEmail: string
  buyerPhone: string
  shippingMethod: StoreShippingMethod
  shippingAddress: StoreOrderShippingAddress | null
  items: StoreOrderItem[]
  subtotal: number
  shippingCost: number
  total: number
  currency: string
  mpPaymentId: string | null
  contactId: string | null
  events: StoreOrderEvent[]
}

export interface StoreCategory {
  id: string
  name: string
  position: number
  productCount: number
}

export interface StoreProductSummary {
  id: string
  name: string
  slug: string
  status: StoreProductStatus
  category: { id: string; name: string } | null
  variantCount: number
  totalStock: number
  priceFrom: number
  priceTo: number
  imageUrl: string | null
  updatedAt: string
}

export interface StoreVariant {
  id: string
  sku: string
  price: number
  compareAtPrice: number | null
  attributes: Record<string, string>
  stock: number
  position: number
}

export interface StoreImage {
  id: string
  url: string
  position: number
}

export interface StoreProduct {
  id: string
  name: string
  slug: string
  description: string | null
  status: StoreProductStatus
  category: { id: string; name: string } | null
  variants: StoreVariant[]
  images: StoreImage[]
  createdAt: string
  updatedAt: string
}

export interface StoreStockMovement {
  id: string
  delta: number
  stockAfter: number
  reason: StockMovementReason
  note: string | null
  createdAt: string
  user: { id: string; name: string } | null
  variant: { id: string; sku: string; productId: string; productName: string }
}

export interface StockAdjustResult {
  variant: StoreVariant
  movement: StoreStockMovement
}

/** Arma la URL final de un archivo de media (`/media/...` → `/api/media/...`). */
export function mediaUrl(url: string | null | undefined): string {
  if (!url) {
    return ''
  }
  if (/^(https?:|data:|blob:)/i.test(url)) {
    return url
  }
  const path = url.startsWith('/') ? url : `/${url}`
  return `${requestBaseUrl()}${path}`
}

export function formatStorePrice(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('es-AR', { style: 'currency', currency }).format(amount)
  } catch {
    return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(amount)
  }
}

export function getStore(): Promise<Store> {
  return apiFetch<Store>('/store')
}

export function saveStore(body: {
  name: string
  slug: string
  currency?: string
  contactEmail?: string | null
  contactPhone?: string | null
  status?: StoreStatus
  pickupEnabled?: boolean
  pickupAddress?: string | null
  shippingEnabled?: boolean
  shippingCost?: number
  notifyEmail?: boolean
  notifyWhatsApp?: boolean
}): Promise<Store> {
  return apiFetch<Store>('/store', { method: 'PUT', body: JSON.stringify(body) })
}

export function getStoreOrders(params?: {
  status?: StoreOrderStatus | ''
  search?: string
  limit?: number
}): Promise<StoreOrderSummary[]> {
  const query = new URLSearchParams()
  if (params?.status) {
    query.set('status', params.status)
  }
  if (params?.search?.trim()) {
    query.set('search', params.search.trim())
  }
  if (params?.limit != null) {
    query.set('limit', String(params.limit))
  }
  const qs = query.toString()
  return apiFetch<{ orders: StoreOrderSummary[] }>(`/store/orders${qs ? `?${qs}` : ''}`).then(
    (data) => data.orders,
  )
}

export function getStoreOrder(id: string): Promise<StoreOrder> {
  return apiFetch<StoreOrder>(`/store/orders/${id}`)
}

export function cancelStoreOrder(
  id: string,
  body?: { reason?: string },
): Promise<StoreOrder> {
  return apiFetch<StoreOrder>(`/store/orders/${id}/cancel`, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
  })
}

export function updateStoreOrderStatus(
  id: string,
  body: {
    status: StoreOrderAdvanceStatus
    trackingCode?: string
    trackingUrl?: string
    note?: string
  },
): Promise<StoreOrder> {
  return apiFetch<StoreOrder>(`/store/orders/${id}/status`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function updateStoreOrderTracking(
  id: string,
  body: { trackingCode: string | null; trackingUrl: string | null },
): Promise<StoreOrder> {
  return apiFetch<StoreOrder>(`/store/orders/${id}/tracking`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function resendStoreOrderNotification(
  id: string,
  body: { event: StoreOrderNotifyEvent },
): Promise<{ queued: StoreNotifyChannel[] }> {
  return apiFetch<{ queued: StoreNotifyChannel[] }>(`/store/orders/${id}/notify`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function getCategories(): Promise<StoreCategory[]> {
  return apiFetch<{ categories: StoreCategory[] }>('/store/categories').then((data) => data.categories)
}

export function createCategory(name: string): Promise<StoreCategory> {
  return apiFetch<StoreCategory>('/store/categories', {
    method: 'POST',
    body: JSON.stringify({ name }),
  })
}

export function updateCategory(
  id: string,
  body: { name?: string; position?: number },
): Promise<StoreCategory> {
  return apiFetch<StoreCategory>(`/store/categories/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export function deleteCategory(id: string): Promise<void> {
  return apiFetch<void>(`/store/categories/${id}`, { method: 'DELETE' })
}

export function getStoreProducts(params?: {
  search?: string
  categoryId?: string
  status?: StoreProductStatus | ''
  lowStock?: boolean
}): Promise<StoreProductSummary[]> {
  const query = new URLSearchParams()
  if (params?.search?.trim()) {
    query.set('search', params.search.trim())
  }
  if (params?.categoryId) {
    query.set('categoryId', params.categoryId)
  }
  if (params?.status) {
    query.set('status', params.status)
  }
  if (params?.lowStock) {
    query.set('lowStock', 'true')
  }
  const qs = query.toString()
  return apiFetch<{ products: StoreProductSummary[] }>(`/store/products${qs ? `?${qs}` : ''}`).then(
    (data) => data.products,
  )
}

export function createStoreProduct(body: {
  name: string
  description?: string
  categoryId?: string | null
  status?: StoreProductStatus
  variants: Array<{
    sku: string
    price: number
    compareAtPrice?: number | null
    attributes?: Record<string, string>
    stock?: number
  }>
}): Promise<StoreProduct> {
  return apiFetch<StoreProduct>('/store/products', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function getStoreProduct(id: string): Promise<StoreProduct> {
  return apiFetch<StoreProduct>(`/store/products/${id}`)
}

export function updateStoreProduct(
  id: string,
  body: {
    name?: string
    description?: string | null
    categoryId?: string | null
    status?: StoreProductStatus
  },
): Promise<StoreProduct> {
  return apiFetch<StoreProduct>(`/store/products/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export function deleteStoreProduct(id: string): Promise<void> {
  return apiFetch<void>(`/store/products/${id}`, { method: 'DELETE' })
}

export function createVariant(
  productId: string,
  body: {
    sku: string
    price: number
    compareAtPrice?: number | null
    attributes?: Record<string, string>
    stock?: number
  },
): Promise<StoreVariant> {
  return apiFetch<StoreVariant>(`/store/products/${productId}/variants`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function updateVariant(
  id: string,
  body: {
    sku?: string
    price?: number
    compareAtPrice?: number | null
    attributes?: Record<string, string>
  },
): Promise<StoreVariant> {
  return apiFetch<StoreVariant>(`/store/variants/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export function deleteVariant(id: string): Promise<void> {
  return apiFetch<void>(`/store/variants/${id}`, { method: 'DELETE' })
}

export function adjustVariantStock(
  id: string,
  body: { mode: StockAdjustMode; quantity: number; note?: string },
): Promise<StockAdjustResult> {
  return apiFetch<StockAdjustResult>(`/store/variants/${id}/stock`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function getStockMovements(params?: {
  variantId?: string
  productId?: string
  limit?: number
}): Promise<StoreStockMovement[]> {
  const query = new URLSearchParams()
  if (params?.variantId) {
    query.set('variantId', params.variantId)
  }
  if (params?.productId) {
    query.set('productId', params.productId)
  }
  if (params?.limit != null) {
    query.set('limit', String(params.limit))
  }
  const qs = query.toString()
  return apiFetch<{ movements: StoreStockMovement[] }>(
    `/store/stock-movements${qs ? `?${qs}` : ''}`,
  ).then((data) => data.movements)
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error('No se pudo leer el archivo.'))
        return
      }
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('No se pudo leer el archivo.'))
    reader.readAsDataURL(file)
  })
}

export async function uploadProductImage(productId: string, file: File): Promise<StoreImage> {
  const dataBase64 = await fileToBase64(file)
  return apiFetch<StoreImage>(`/store/products/${productId}/images`, {
    method: 'POST',
    body: JSON.stringify({ contentType: file.type || 'image/jpeg', dataBase64 }),
  })
}

export function reorderProductImages(productId: string, imageIds: string[]): Promise<StoreImage[]> {
  return apiFetch<{ images: StoreImage[] }>(`/store/products/${productId}/images/order`, {
    method: 'PATCH',
    body: JSON.stringify({ imageIds }),
  }).then((data) => data.images)
}

export function deleteProductImage(id: string): Promise<void> {
  return apiFetch<void>(`/store/images/${id}`, { method: 'DELETE' })
}

// ---------------------------------------------------------------------------
// Presupuestos
// ---------------------------------------------------------------------------

export interface QuoteItem {
  description: string
  quantity: number
  /** Centavos. */
  unitPrice: number
}

export type QuoteStatus = 'draft' | 'sent' | 'accepted' | 'rejected'
/** "expired" no se guarda: es un enviado con la validez vencida. */
export type QuoteDisplayStatus = QuoteStatus | 'expired'

export interface Quote {
  id: string
  number: number
  status: QuoteStatus
  displayStatus: QuoteDisplayStatus
  items: QuoteItem[]
  subtotal: number
  discountPercent: number
  total: number
  notes: string
  validUntil: string | null
  publicToken: string
  sentAt: string | null
  sentVia: string | null
  respondedAt: string | null
  respondedBy: string | null
  rejectReason: string | null
  createdAt: string
  updatedAt: string
  deal: { id: string; title: string; stage: string; conversationId: string | null }
  businessName: string
  /** Por dónde mandarlo: la conversación de la oportunidad o la última del cliente. */
  conversationId: string | null
  contact: { id: string; name: string | null; externalId: string | null; channelType: ContactChannelType | null }
}

export interface QuoteInput {
  items?: QuoteItem[]
  discountPercent?: number
  notes?: string
  validDays?: number
}

export interface QuoteSummary {
  sentThisMonth: { count: number; total: number }
  acceptedThisMonth: { count: number; total: number }
  open: { count: number; total: number }
  waitingFollowUp: number
  expired: number
}

export function listQuotes(filter: { status?: QuoteDisplayStatus; dealId?: string } = {}): Promise<Quote[]> {
  const params = new URLSearchParams()
  if (filter.status) params.set('status', filter.status)
  if (filter.dealId) params.set('dealId', filter.dealId)
  const query = params.toString()
  return apiFetch<Quote[]>(`/quotes${query ? `?${query}` : ''}`)
}

export function getQuoteSummary(): Promise<QuoteSummary> {
  return apiFetch<QuoteSummary>('/quotes/summary')
}

export function getQuote(id: string): Promise<Quote> {
  return apiFetch<Quote>(`/quotes/${id}`)
}

export function createQuote(
  body: QuoteInput & { dealId?: string; contactId?: string; conversationId?: string },
): Promise<Quote> {
  return apiFetch<Quote>('/quotes', { method: 'POST', body: JSON.stringify(body) })
}

export function updateQuote(id: string, body: QuoteInput): Promise<Quote> {
  return apiFetch<Quote>(`/quotes/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
}

export function deleteQuote(id: string): Promise<void> {
  return apiFetch<void>(`/quotes/${id}`, { method: 'DELETE' })
}

export function markQuoteSent(id: string, via: 'chat' | 'link' | 'otro', followUpDays?: number): Promise<Quote> {
  return apiFetch<Quote>(`/quotes/${id}/sent`, {
    method: 'POST',
    body: JSON.stringify(followUpDays === undefined ? { via } : { via, followUpDays }),
  })
}

export function acceptQuote(id: string): Promise<Quote> {
  return apiFetch<Quote>(`/quotes/${id}/accept`, { method: 'POST', body: '{}' })
}

export function rejectQuote(id: string, reason?: string): Promise<Quote> {
  return apiFetch<Quote>(`/quotes/${id}/reject`, {
    method: 'POST',
    body: JSON.stringify(reason ? { reason } : {}),
  })
}

export function duplicateQuote(id: string): Promise<Quote> {
  return apiFetch<Quote>(`/quotes/${id}/duplicate`, { method: 'POST', body: '{}' })
}

export function sendConversationMessage(conversationId: string, content: string): Promise<unknown> {
  return apiFetch(`/conversations/${conversationId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content }),
  })
}

export interface PublicQuote {
  business: { name: string; zona: string; horarios: string; web: string; mediosDePago: string }
  number: number
  displayStatus: QuoteDisplayStatus
  items: QuoteItem[]
  subtotal: number
  discountPercent: number
  total: number
  notes: string
  validUntil: string | null
  sentAt: string | null
  contactName: string | null
}

export function getPublicQuote(token: string): Promise<PublicQuote> {
  return apiFetch<PublicQuote>(`/public/quotes/${encodeURIComponent(token)}`)
}

export function acceptPublicQuote(token: string): Promise<{ displayStatus: QuoteDisplayStatus }> {
  return apiFetch(`/public/quotes/${encodeURIComponent(token)}/accept`, { method: 'POST', body: '{}' })
}

// ---------------------------------------------------------------------------
// Historial del cliente
// ---------------------------------------------------------------------------

export type ContactHistoryItem =
  | {
      type: 'conversation'
      at: string
      id: string
      channelType: ContactChannelType
      channelName: string
      status: string
      firstMessage: string | null
      messageCount: number
    }
  | { type: 'quote'; at: string; id: string; number: number; total: number; status: QuoteDisplayStatus; itemsSummary: string }
  | { type: 'won' | 'lost'; at: string; id: string; title: string; value: number }
  | { type: 'appointment'; at: string; id: string; title: string; status: string }
  | { type: 'order'; at: string; id: string; number: number; total: number; status: string }

export interface ContactHistory {
  summary: {
    firstContactAt: string | null
    lastContactAt: string | null
    conversations: number
    purchases: { count: number; total: number }
    openQuotes: { count: number; total: number }
    channels: Array<{ type: ContactChannelType; name: string }>
  }
  items: ContactHistoryItem[]
}

export interface ContactDuplicate {
  id: string
  name: string
  phone: string | null
  email: string | null
  channelType: ContactChannelType | null
  channelName: string
}

export function getContactHistory(contactId: string): Promise<ContactHistory> {
  return apiFetch<ContactHistory>(`/contacts/${contactId}/history`)
}

export function getContactDuplicates(contactId: string): Promise<ContactDuplicate[]> {
  return apiFetch<ContactDuplicate[]>(`/contacts/${contactId}/duplicates`)
}

/** Agrupa a `otherId` como la misma persona que `contactId`. */
export function linkContacts(contactId: string, otherId: string): Promise<{ primaryContactId: string }> {
  return apiFetch(`/contacts/${contactId}/link`, { method: 'POST', body: JSON.stringify({ contactId: otherId }) })
}

export function unlinkContact(contactId: string): Promise<{ ok: true }> {
  return apiFetch(`/contacts/${contactId}/unlink`, { method: 'POST', body: '{}' })
}
