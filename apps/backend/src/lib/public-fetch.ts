import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { privateHostsAllowed } from './action-url';

/**
 * `fetch` para URLs que elige un tenant (acciones personalizadas). Resuelve el nombre una sola
 * vez, rechaza la petición si alguna respuesta es una dirección interna y se conecta a la IP ya
 * validada (no vuelve a resolver), así un DNS que cambia de respuesta no puede meter otra IP.
 * Nunca sigue redirecciones.
 */

// Listas separadas: BlockList compara una IPv4 contra las reglas IPv6 como si fuera ::ffff:a.b.c.d,
// y la regla ::ffff:0:0/96 bloquearía todas las IPv4.
const blockedIpv4 = new BlockList();
const blockedIpv6 = new BlockList();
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
  blockedIpv4.addSubnet(network, prefix, 'ipv4');
}
// Los rangos IPv6 que llevan una IPv4 adentro (mapeadas, compatibles, NAT64, 6to4) se bloquean
// enteros para no tener que interpretar la IPv4 embebida.
for (const [network, prefix] of [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blockedIpv6.addSubnet(network, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) {
    return false;
  }
  return family === 4 ? !blockedIpv4.check(address, 'ipv4') : !blockedIpv6.check(address, 'ipv6');
}

export class BlockedDestinationError extends Error {
  constructor(hostname: string) {
    super(`El destino ${hostname} resuelve a una dirección interna.`);
    this.name = 'BlockedDestinationError';
  }
}

interface ResolvedDestination {
  address: string;
  family: 4 | 6;
}

async function resolvePublicDestination(hostname: string): Promise<ResolvedDestination> {
  const literalFamily = isIP(hostname);
  const answers =
    literalFamily !== 0
      ? [{ address: hostname, family: literalFamily }]
      : await dns.lookup(hostname, { all: true, verbatim: true });
  if (answers.length === 0) {
    throw new Error(`No se pudo resolver ${hostname}.`);
  }
  if (!privateHostsAllowed() && answers.some((answer) => !isPublicAddress(answer.address))) {
    throw new BlockedDestinationError(hostname);
  }
  const chosen = answers[0];
  return { address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

function requestHeaders(init: RequestInit | undefined, host: string): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  new Headers(init?.headers).forEach((value, key) => {
    headers[key] = value;
  });
  headers.host = host;
  return headers;
}

function responseHeaders(message: http.IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(message.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else if (value !== undefined) {
      headers.append(key, value);
    }
  }
  return headers;
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export async function publicFetch(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Solo se permiten URLs http o https.');
  }
  if (url.username || url.password) {
    throw new Error('La URL no puede incluir usuario ni contraseña.');
  }
  if (typeof init?.body !== 'string' && init?.body !== undefined && init?.body !== null) {
    throw new Error('Solo se admite un cuerpo de texto.');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const destination = await resolvePublicDestination(hostname);
  init?.signal?.throwIfAborted();

  const isHttps = url.protocol === 'https:';
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? init.body : undefined;
  const options: https.RequestOptions = {
    host: destination.address,
    family: destination.family,
    port: url.port ? Number(url.port) : isHttps ? 443 : 80,
    path: `${url.pathname}${url.search}`,
    method,
    headers: requestHeaders(init, url.host),
    agent: false,
    signal: init?.signal ?? undefined,
    ...(isHttps && isIP(hostname) === 0 ? { servername: hostname } : {}),
  };

  return new Promise<Response>((resolve, reject) => {
    const request = (isHttps ? https : http).request(options, (message) => {
      const status = message.statusCode ?? 0;
      try {
        const hasBody = method !== 'HEAD' && !NULL_BODY_STATUSES.has(status);
        if (!hasBody) {
          message.resume();
        }
        resolve(
          new Response(
            hasBody ? (Readable.toWeb(message) as WebReadableStream<Uint8Array> as ReadableStream<Uint8Array>) : null,
            { status, statusText: message.statusMessage, headers: responseHeaders(message) },
          ),
        );
      } catch (error) {
        message.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    request.end(body);
  });
}
