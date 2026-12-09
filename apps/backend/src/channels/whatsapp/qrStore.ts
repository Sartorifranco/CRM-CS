import Redis from 'ioredis';
import { createRedisConnection } from '../../lib/redis';

const QR_TTL_SECONDS = 90;

let redis: Redis | undefined;

function qrKey(channelId: string): string {
  return `whatsapp:qr:${channelId}`;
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

export async function saveQr(channelId: string, dataUrl: string): Promise<void> {
  const client = await getRedis();
  await client.set(qrKey(channelId), dataUrl, 'EX', QR_TTL_SECONDS);
}

export async function readQr(channelId: string): Promise<string | null> {
  const client = await getRedis();
  return client.get(qrKey(channelId));
}

export async function clearQr(channelId: string): Promise<void> {
  const client = await getRedis();
  await client.del(qrKey(channelId));
}

export async function closeQrRedis(): Promise<void> {
  if (!redis) {
    return;
  }
  const current = redis;
  redis = undefined;
  await current.quit().catch(() => current.disconnect());
}
