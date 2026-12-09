import dns from 'node:dns';
import net from 'node:net';

/**
 * El host IMAP/SMTP lo escribe un usuario del tenant y el que abre el socket es
 * el backend, así que no puede apuntar a la red interna (SSRF): ni loopback, ni
 * direcciones privadas o link-local (metadata de la nube), ni nombres de la red
 * de Docker Compose (`redis`, `postgres`).
 *
 * El nombre se resuelve una sola vez acá y la conexión se abre contra esa IP;
 * el nombre original solo viaja como servername de TLS. Si el cliente IMAP o
 * SMTP resolviera de nuevo, un DNS que cambia de respuesta entre el chequeo y
 * el dial se saltearía el control.
 */

export class BlockedMailHostError extends Error {
  readonly code = 'EBLOCKEDHOST';

  constructor() {
    super('El host de email no está permitido');
    this.name = 'BlockedMailHostError';
  }
}

export interface MailTarget {
  /** IP ya verificada contra la que se abre el socket. */
  address: string;
  /** Nombre para SNI y para validar el certificado; no se usa para conectar. */
  servername?: string;
}

// Una lista por familia: BlockList compara una IPv4 también contra las reglas
// IPv6 (como ::ffff:a.b.c.d), y la regla ::ffff:0:0/96 bloquearía toda IPv4.
const blockedV4 = new net.BlockList();
const blockedV6 = new net.BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  // Incluye :: y ::1, y las IPv4-compatibles.
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blockedV6.addSubnet(network, prefix, 'ipv6');
}

const INTERNAL_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.home.arpa', '.lan'];
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// El TLD empieza con letra: deja afuera "127.1", "0x7f.0.0.1" y otras formas
// numéricas que getaddrinfo convierte en IPs.
const TOP_LABEL = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isAllowedMailAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family === 6) return !blockedV6.check(address, 'ipv6');
  return false;
}

function isAllowedHostname(host: string): boolean {
  if (host === 'localhost' || INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return false;
  }
  const labels = host.split('.');
  // Un nombre de una sola etiqueta es un servicio de la red local (Compose, /etc/hosts).
  if (labels.length < 2) return false;
  const top = labels[labels.length - 1];
  return labels.every((label) => LABEL.test(label)) && TOP_LABEL.test(top);
}

function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

/**
 * Devuelve la IP a la que conectar. Rechaza el host si es una IP interna, un
 * nombre interno, o si cualquiera de las direcciones a las que resuelve lo es.
 */
export async function resolveMailHost(rawHost: string): Promise<MailTarget> {
  const host = normalizeHost(rawHost);
  if (net.isIP(host)) {
    if (!isAllowedMailAddress(host)) throw new BlockedMailHostError();
    return { address: host };
  }
  if (!isAllowedHostname(host)) throw new BlockedMailHostError();

  const answers = await dns.promises.lookup(host, { all: true, verbatim: true });
  const addresses = answers.map((answer) => answer.address);
  if (addresses.length === 0 || !addresses.every(isAllowedMailAddress)) {
    throw new BlockedMailHostError();
  }
  // IPv4 primero: en Docker suele no haber salida IPv6.
  const address = addresses.find((entry) => net.isIPv4(entry)) ?? addresses[0];
  return { address, servername: host };
}
