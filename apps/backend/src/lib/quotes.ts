/** Cálculos de presupuestos, sin base de datos (se prueban solos). */

export interface QuoteItem {
  description: string;
  /** Admite decimales: metros, kilos. */
  quantity: number;
  /** Centavos. */
  unitPrice: number;
}

export const MAX_QUOTE_ITEMS = 100;

export function lineTotal(item: QuoteItem): number {
  return Math.round(item.quantity * item.unitPrice);
}

export function quoteSubtotal(items: QuoteItem[]): number {
  return items.reduce((sum, item) => sum + lineTotal(item), 0);
}

export function quoteTotal(items: QuoteItem[], discountPercent: number): number {
  const subtotal = quoteSubtotal(items);
  return subtotal - Math.round((subtotal * discountPercent) / 100);
}

/** Lee los ítems guardados (o recibidos) y descarta los rotos. */
export function readQuoteItems(raw: unknown): QuoteItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const items: QuoteItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const description = typeof record.description === 'string' ? record.description.trim() : '';
    const quantity = Number(record.quantity);
    const unitPrice = Number(record.unitPrice);
    if (!description || !Number.isFinite(quantity) || quantity <= 0 || !Number.isInteger(unitPrice) || unitPrice < 0) {
      continue;
    }
    items.push({ description, quantity: Math.round(quantity * 1000) / 1000, unitPrice });
  }
  return items;
}

export type QuoteDisplayStatus = 'draft' | 'sent' | 'expired' | 'accepted' | 'rejected';

/** "Vencido" no se guarda: es un enviado cuya validez ya pasó. */
export function displayStatus(
  status: 'draft' | 'sent' | 'accepted' | 'rejected',
  validUntil: Date | null,
  now = new Date(),
): QuoteDisplayStatus {
  if (status === 'sent' && validUntil && validUntil.getTime() < now.getTime()) {
    return 'expired';
  }
  return status;
}

/** Fin del día (hora argentina) dentro de `days` días: hasta ahí vale el presupuesto. */
export function validUntilFrom(days: number, from = new Date()): Date {
  const AR_OFFSET_MS = 3 * 60 * 60 * 1000;
  const local = new Date(from.getTime() - AR_OFFSET_MS);
  local.setUTCDate(local.getUTCDate() + days);
  local.setUTCHours(23, 59, 59, 0);
  return new Date(local.getTime() + AR_OFFSET_MS);
}

/** Próximo día hábil a las 10 (hora argentina), pasados `days` días: cuándo hacer el seguimiento. */
export function followUpDate(days: number, from = new Date()): Date {
  const AR_OFFSET_MS = 3 * 60 * 60 * 1000;
  const local = new Date(from.getTime() - AR_OFFSET_MS);
  local.setUTCDate(local.getUTCDate() + days);
  while (local.getUTCDay() === 0 || local.getUTCDay() === 6) {
    local.setUTCDate(local.getUTCDate() + 1);
  }
  local.setUTCHours(10, 0, 0, 0);
  return new Date(local.getTime() + AR_OFFSET_MS);
}

export function followUpTitle(number: number): string {
  return `Seguimiento del presupuesto N.º ${number}`;
}
