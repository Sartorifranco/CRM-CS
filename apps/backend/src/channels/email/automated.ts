/**
 * Detecta correos que no escribió una persona: boletines, avisos de sistemas, respuestas
 * automáticas y rebotes. La IA no tiene que contestarlos: gasta cupo y, si del otro lado hay otro
 * contestador, se arma un bucle sin fin.
 */

const AUTOMATED_SENDER =
  /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|no[-_.]?responder|noresponder|mailer-daemon|postmaster|bounces?)([-_.+].*)?$/i;

/** `mailparser` devuelve cada encabezado como texto, objeto, fecha o lista. */
function headerText(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim().toLowerCase();
  }
  if (Array.isArray(value)) {
    return value.map(headerText).join(' ').trim();
  }
  if (value && typeof value === 'object') {
    const record = value as { value?: unknown; text?: unknown };
    return headerText(record.text ?? record.value);
  }
  return '';
}

export function isAutomatedEmail(from: string, header: (name: string) => unknown): boolean {
  if (AUTOMATED_SENDER.test(from.split('@')[0] ?? '')) {
    return true;
  }
  const autoSubmitted = headerText(header('auto-submitted'));
  if (autoSubmitted && autoSubmitted !== 'no') {
    return true;
  }
  if (/\b(bulk|list|junk|auto_reply)\b/.test(headerText(header('precedence')))) {
    return true;
  }
  // mailparser agrupa List-Id, List-Unsubscribe y similares bajo `list`.
  return ['list', 'list-id', 'list-unsubscribe', 'x-autoreply', 'x-autorespond'].some((name) =>
    Boolean(header(name)),
  );
}
