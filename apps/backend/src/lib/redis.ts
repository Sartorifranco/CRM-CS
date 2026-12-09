import Redis from 'ioredis';

export function redisUrl(): string {
  return process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
}

export function createRedisConnection(): Redis {
  const redis = new Redis(redisUrl(), {
    maxRetriesPerRequest: null,
    connectTimeout: 2000,
    enableOfflineQueue: false,
    lazyConnect: true,
  });
  redis.on('error', (error: Error) => {
    console.error('Redis:', error.message);
  });
  return redis;
}
