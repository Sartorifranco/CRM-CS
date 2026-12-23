/** 5493517654321 → +54 9 351 765-4321. Otros países quedan con el + adelante. */
export function formatPhone(digits: string): string {
  if (digits.endsWith('@lid')) return '—'
  const argentina = /^549(11|[23]\d{2})(\d{3,4})(\d{4})$/.exec(digits)
  if (argentina && digits.length === 13) {
    return `+54 9 ${argentina[1]} ${argentina[2]}-${argentina[3]}`
  }
  return /^\d{8,15}$/.test(digits) ? `+${digits}` : digits
}

/** Los ids privados de WhatsApp (`@lid`) y de Telegram no le dicen nada a una persona. */
function readableId(externalId: string | null, channelType?: string | null): string | null {
  if (!externalId || channelType === 'webchat' || externalId.endsWith('@lid')) return null
  if (channelType === 'whatsapp') return formatPhone(externalId)
  if (channelType === 'telegram' || channelType === 'mercadolibre') return null
  return externalId
}

const UNNAMED: Record<string, string> = {
  webchat: 'Visitante del chat web',
  whatsapp: 'Contacto de WhatsApp',
  telegram: 'Contacto de Telegram',
  mercadolibre: 'Comprador de Mercado Libre',
}

export function contactDisplayName(
  contact: { name?: string | null; externalId: string | null },
  channelType?: string | null,
): string {
  const name = contact.name?.trim()
  // Sin nombre, el backend guarda el identificador del canal como nombre.
  if (name && name !== contact.externalId) return name
  return (
    readableId(contact.externalId, channelType) ??
    (channelType ? UNNAMED[channelType] : undefined) ??
    'Contacto sin nombre'
  )
}

/** Identificador secundario visible; null si no debe mostrarse. */
export function contactSecondaryId(
  contact: { externalId: string | null },
  channelType?: string | null,
): string | null {
  return readableId(contact.externalId, channelType)
}
