import { describeEscalationReason } from './escalationReason.ts'

const STAGE_LABEL: Record<string, string> = {
  new: 'Nuevo',
  qualifying: 'En conversación',
  proposal: 'Presupuesto enviado',
  negotiation: 'Negociando',
  won: 'Ganado',
  lost: 'Perdido',
}

const ROLE_LABEL: Record<string, string> = {
  customer_service: 'atención al cliente',
  post_sale: 'posventa',
  sales_prospecting: 'prospección',
  custom: 'personalizado',
  admin: 'administrador',
  agent: 'integrante',
}

function asRecord(metadata: unknown): Record<string, unknown> {
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    return metadata as Record<string, unknown>
  }
  return {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function stageName(value: unknown): string {
  const stage = text(value)
  if (!stage) {
    return 'sin etapa'
  }
  return STAGE_LABEL[stage] ?? stage
}

function roleName(value: unknown): string {
  const role = text(value)
  if (!role) {
    return ''
  }
  return ROLE_LABEL[role] ?? role
}

function channelName(value: unknown): string {
  if (value === 'whatsapp') {
    return 'WhatsApp'
  }
  if (value === 'email') {
    return 'el correo'
  }
  if (value === 'webchat') {
    return 'el chat web'
  }
  if (value === 'telegram') {
    return 'Telegram'
  }
  if (value === 'mercadolibre') {
    return 'Mercado Libre'
  }
  return 'un canal'
}

type AuditPhrase = (metadata: Record<string, unknown>) => string

const AUDIT_LABELS: Record<string, AuditPhrase> = {
  'conversation.assigned': () => 'tomó la conversación',
  'conversation.escalated': (metadata) => {
    const readable = describeEscalationReason(text(metadata.reason))
    return readable
      ? `derivó la conversación al equipo: ${readable}`
      : 'derivó la conversación al equipo'
  },
  'conversation.released': () => 'liberó la conversación',
  'conversation.closed': () => 'cerró la conversación',
  'conversation.agent_profile_changed': () => 'cambió el asistente de la conversación',
  'conversation.tags_changed': () => 'cambió las etiquetas de la conversación',
  'deal.created': () => 'creó una oportunidad',
  'deal.stage_changed': (metadata) =>
    `movió la oportunidad de ${stageName(metadata.from)} a ${stageName(metadata.to)}`,
  'deal.assigned': () => 'reasignó la oportunidad',
  'deal.deleted': () => 'borró la oportunidad',
  'quote.sent': (metadata) => `envió el presupuesto N.º ${String(metadata.number ?? '')}`,
  'quote.accepted': (metadata) =>
    metadata.by === 'cliente'
      ? `registró que el cliente aceptó el presupuesto N.º ${String(metadata.number ?? '')}`
      : `marcó aceptado el presupuesto N.º ${String(metadata.number ?? '')}`,
  'quote.rejected': (metadata) => `marcó rechazado el presupuesto N.º ${String(metadata.number ?? '')}`,
  'agent_profile.created': (metadata) => {
    const name = text(metadata.name)
    const role = roleName(metadata.role)
    if (!name) {
      return 'creó un asistente'
    }
    return role ? `creó el asistente ${name} (${role})` : `creó el asistente ${name}`
  },
  'agent_profile.updated': (metadata) => {
    const name = text(metadata.name)
    return name ? `editó el asistente ${name}` : 'editó un asistente'
  },
  'agent_profile.deleted': (metadata) => {
    const name = text(metadata.name)
    return name ? `borró el asistente ${name}` : 'borró un asistente'
  },
  'team.invited': (metadata) => {
    const email = text(metadata.email)
    const role = roleName(metadata.role)
    if (!email) {
      return 'invitó a alguien al equipo'
    }
    return role ? `invitó a ${email} como ${role}` : `invitó a ${email}`
  },
  'team.removed': (metadata) => {
    const email = text(metadata.email)
    return email ? `removió a ${email} del equipo` : 'removió a alguien del equipo'
  },
  'ai_action.schedule_appointment': (metadata) => {
    const title = text(metadata.title)
    if (metadata.ok === false) {
      return 'intentó agendar un turno, pero no se pudo'
    }
    return title ? `agendó un turno: ${title}` : 'agendó un turno'
  },
  'ai_action.create_payment_link': (metadata) =>
    metadata.ok === false
      ? 'intentó generar un link de pago, pero no se pudo'
      : 'generó un link de pago',
  'ai_action.call_custom_action': (metadata) => {
    const name = text(metadata.name)
    const label = name ? `la acción ${name}` : 'una acción personalizada'
    return metadata.ok === false ? `intentó ejecutar ${label}, pero falló` : `ejecutó ${label}`
  },
  'channel.connected': (metadata) => `conectó ${channelName(metadata.type)}`,
  'channel.disconnected': (metadata) => `desconectó ${channelName(metadata.type)}`,
  'business_info.updated': () => 'actualizó los datos del negocio',
  'onboarding.completed': () => 'terminó la configuración inicial',
}

export function describeAuditAction(action: string, metadata: unknown): string {
  const phrase = AUDIT_LABELS[action]
  if (!phrase) {
    return action
  }
  return phrase(asRecord(metadata))
}
