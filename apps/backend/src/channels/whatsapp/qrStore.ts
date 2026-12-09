import Redis from 'ioredis';
import { createRedisConnection } from '../../lib/redis';

const QR_TTL_SECONDS = 90;

let redis: Redis | undefined;

function qrKey(tenantId: string): string {
  return `whatsapp:qr:${tenantId}`;
}

async function getRedis(): Promise<Redis> {
  if (!redis || redis.status === 'end') {
    redis = createRedisConnection();
  }
  if (redis.status === 'wait') {
    await redis.connect();
  }
  return redis;
}

export async function saveQr(tenantId: string, dataUrl: string): Promise<void> {
  const client = await getRedis();
  await client.set(qrKey(tenantId), dataUrl, 'EX', QR_TTL_SECONDS);
}

export async function readQr(tenantId: string): Promise<string | null> {
  const client = await getRedis();
  return client.get(qrKey(tenantId));
}

export async function clearQr(tenantId: string): Promise<void> {
  const client = await getRedis();
  await client.del(qrKey(tenantId));
}

export async function closeQrRedis(): Promise<void> {
  if (!redis) {
    return;
  }
  const current = redis;
  redis = undefined;
  await current.quit().catch(() => current.disconnect());
}
