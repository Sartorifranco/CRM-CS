import { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { createRedisConnection } from '../lib/redis';

const CHECK_TIMEOUT_MS = 2_500;

async function passes(check: () => Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), CHECK_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function pingRedis(): Promise<void> {
  const redis = createRedisConnection();
  try {
    await redis.connect();
    await redis.ping();
  } finally {
    redis.disconnect();
  }
}

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  // El proceso responde. Lo usa Docker: no mira la base para no reiniciar el API si se cae otro.
  app.get('/health', async () => {
    return { status: 'ok' };
  });

  // Para un monitor externo (UptimeRobot y similares): 503 si falta la base o Redis.
  app.get(
    '/health/ready',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (_request, reply) => {
      const [database, redis] = await Promise.all([
        passes(() => prisma.$queryRaw`SELECT 1`),
        passes(pingRedis),
      ]);
      const ok = database && redis;
      return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'error', database, redis });
    },
  );
}
