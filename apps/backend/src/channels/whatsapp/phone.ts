const WHATSAPP_MIN_DIGITS = 8;
const WHATSAPP_MAX_DIGITS = 15;

/**
 * Normaliza un número de WhatsApp a solo dígitos.
 * Si quedan 10 dígitos (móvil argentino sin código de país), antepone `549`.
 */
export function normalizeWhatsAppNumber(raw: string): string | null {
  let digits = raw.replace(/\D/g, '');
  if (digits.length === 10) {
    digits = `549${digits}`;
  }
  if (digits.length < WHATSAPP_MIN_DIGITS || digits.length > WHATSAPP_MAX_DIGITS) {
    return null;
  }
  return digits;
}
