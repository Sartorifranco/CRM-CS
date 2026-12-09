import type { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { encryptHeaders, encryptSecret } from './secrets';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

/**
 * Cifra lo que haya quedado en texto plano de antes de definir SECRETS_KEY. Idempotente: lo ya
 * cifrado no cambia. Corre al arrancar el API; los demás procesos leen los dos formatos.
 * `tenantId` limita a una empresa (lo usan las pruebas, que comparten la base).
 */
export async function encryptStoredSecrets(tenantId?: string): Promise<number> {
  if (!process.env.SECRETS_KEY?.trim()) {
    return 0;
  }
  let changed = 0;

  for (const row of await prisma.paymentIntegration.findMany({
    where: { tenantId },
    select: { id: true, accessToken: true },
  })) {
    const accessToken = encryptSecret(row.accessToken);
    if (accessToken !== row.accessToken) {
      // Se compara el valor leído: si alguien lo cambió en el medio, gana su cambio.
      const updated = await prisma.paymentIntegration.updateMany({
        where: { id: row.id, accessToken: row.accessToken },
        data: { accessToken },
      });
      changed += updated.count;
    }
  }

  for (const row of await prisma.channel.findMany({
    where: { tenantId, type: { in: ['email', 'telegram', 'mercadolibre'] } },
    select: { id: true, config: true },
  })) {
    const config = asRecord(row.config);
    let dirty = false;
    for (const field of ['password', 'botToken', 'clientSecret', 'accessToken', 'refreshToken']) {
      const value = config[field];
      if (typeof value === 'string' && value) {
        const encrypted = encryptSecret(value);
        dirty ||= encrypted !== value;
        config[field] = encrypted;
      }
    }
    if (dirty) {
      const updated = await prisma.channel.updateMany({
        where: { id: row.id, config: { equals: row.config as Prisma.InputJsonValue } },
        data: { config: config as Prisma.InputJsonValue },
      });
      changed += updated.count;
    }
  }

  for (const row of await prisma.customAction.findMany({
    where: { tenantId },
    select: { id: true, headersJson: true },
  })) {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(asRecord(row.headersJson))) {
      if (typeof value === 'string') {
        headers[name] = value;
      }
    }
    const encrypted = encryptHeaders(headers);
    if (Object.keys(headers).some((name) => headers[name] !== encrypted[name])) {
      const updated = await prisma.customAction.updateMany({
        where: { id: row.id, headersJson: { equals: row.headersJson as Prisma.InputJsonValue } },
        data: { headersJson: encrypted },
      });
      changed += updated.count;
    }
  }
  return changed;
}
