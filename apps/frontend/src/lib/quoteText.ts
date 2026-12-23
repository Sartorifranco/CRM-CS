import type { PublicQuote, Quote, QuoteDisplayStatus, QuoteItem } from './api.ts'

const money = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 2 })
const quantityFormat = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 3 })

export function formatCents(cents: number): string {
  return money.format(cents / 100)
}

export function formatQuantity(quantity: number): string {
  return quantityFormat.format(quantity)
}

/**
 * Lee un importe como lo escribe alguien de acá: "12.500", "12500,50", "$ 1.200". Devuelve
 * centavos, o null si no es un número.
 */
export function parseMoney(text: string): number | null {
  let clean = text.replace(/[^\d.,-]/g, '')
  if (!clean) return null
  const lastComma = clean.lastIndexOf(',')
  const lastDot = clean.lastIndexOf('.')
  if (lastComma > lastDot) {
    clean = clean.replace(/\./g, '').replace(',', '.')
  } else if (lastDot > lastComma && lastComma >= 0) {
    clean = clean.replace(/,/g, '')
  } else if (lastDot >= 0 && clean.split('.').length > 2) {
    clean = clean.replace(/\./g, '')
  } else if (lastDot >= 0 && clean.length - lastDot - 1 === 3) {
    // "12.500": punto de miles.
    clean = clean.replace('.', '')
  }
  const value = Number(clean)
  if (!Number.isFinite(value) || value < 0) return null
  return Math.round(value * 100)
}

/** Cantidad con coma o punto decimal. */
export function parseQuantity(text: string): number | null {
  const value = Number(text.trim().replace(',', '.'))
  return Number.isFinite(value) && value > 0 ? value : null
}

export function lineTotal(item: QuoteItem): number {
  return Math.round(item.quantity * item.unitPrice)
}

export function quoteTotals(items: QuoteItem[], discountPercent: number) {
  const subtotal = items.reduce((sum, item) => sum + lineTotal(item), 0)
  const discount = Math.round((subtotal * discountPercent) / 100)
  return { subtotal, discount, total: subtotal - discount }
}

export const QUOTE_STATUS_LABEL: Record<QuoteDisplayStatus, string> = {
  draft: 'Borrador',
  sent: 'Enviado',
  expired: 'Vencido',
  accepted: 'Aceptado',
  rejected: 'Rechazado',
}

export const QUOTE_STATUS_TAG: Record<QuoteDisplayStatus, string> = {
  draft: 'tag tag-neutral',
  sent: 'tag tag-amber',
  expired: 'tag tag-red',
  accepted: 'tag tag-sage',
  rejected: 'tag tag-neutral',
}

export function publicQuoteUrl(token: string): string {
  return `${window.location.origin}/presupuesto/${token}`
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString('es-AR', { day: 'numeric', month: 'numeric', timeZone: 'America/Argentina/Cordoba' })
}

/** El mensaje que se manda por el chat: se lee bien en WhatsApp y trae el link para imprimir. */
export function quoteMessage(quote: Quote | PublicQuote, options: { businessName?: string; link?: string; contactName?: string | null }) {
  const firstName = options.contactName?.trim().split(/\s+/)[0]
  const lines: string[] = []
  lines.push(
    `${firstName ? `Hola ${firstName}, ` : 'Hola, '}te paso el presupuesto N.º ${quote.number}${options.businessName ? ` de ${options.businessName}` : ''}:`,
  )
  lines.push('')
  for (const item of quote.items) {
    const quantity = item.quantity === 1 ? '' : `${formatQuantity(item.quantity)} × ${formatCents(item.unitPrice)} = `
    lines.push(`• ${item.description}: ${quantity}${formatCents(lineTotal(item))}`)
  }
  const { discount, total } = quoteTotals(quote.items, quote.discountPercent)
  if (discount > 0) {
    lines.push(`Descuento ${quote.discountPercent} %: −${formatCents(discount)}`)
  }
  lines.push(`*Total: ${formatCents(total)}*`)
  if (quote.validUntil) {
    lines.push(`Válido hasta el ${shortDate(quote.validUntil)}.`)
  }
  if (quote.notes.trim()) {
    lines.push('', quote.notes.trim())
  }
  if (options.link) {
    lines.push('', `Para verlo, imprimirlo o aceptarlo: ${options.link}`)
  }
  return lines.join('\n')
}
