/**
 * Validación de la URL de una acción personalizada. El backend hace la llamada HTTP
 * en nombre del tenant, así que no se permiten destinos de red interna (SSRF).
 *
 * Esta validación mira el host tal como viene escrito, para avisar al guardar. La que
 * protege de verdad es `publicFetch` (lib/public-fetch.ts), que resuelve el DNS y se
 * conecta solo a la IP validada. Para desarrollo local ambas se pueden saltear con
 * CUSTOM_ACTIONS_ALLOW_PRIVATE_HOSTS=true.
 */

export function privateHostsAllowed(): boolean {
  return process.env.CUSTOM_ACTIONS_ALLOW_PRIVATE_HOSTS === 'true';
}

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) {
    return false;
  }
  const [a, b] = [Number(match[1]), Number(match[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isPrivateHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  // Un nombre sin punto (ej. un servicio de Docker Compose) solo existe en la red interna.
  if (!host.includes('.') && !host.includes(':')) {
    return true;
  }
  if (host.includes(':')) {
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('::ffff:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80')
    );
  }
  return isPrivateIpv4(host);
}

/** Devuelve un mensaje de error en español si la URL no es válida para una acción; `null` si está bien. */
export function validateActionUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'La URL no es válida.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'La URL tiene que empezar con http:// o https://.';
  }
  if (url.username || url.password) {
    return 'La URL no puede incluir usuario ni contraseña; usá los headers.';
  }
  if (!privateHostsAllowed() && isPrivateHost(url.hostname)) {
    return 'La URL apunta a una dirección interna, que no está permitida.';
  }
  return null;
}
