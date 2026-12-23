import { Queue } from 'bullmq';
import { redisUrl } from '../lib/redis';

export const MERCADOLIBRE_POLL_QUEUE = 'mercadolibre-poll';
/** Las preguntas no necesitan segundos; cada minuto cuida el límite de pedidos de la API. */
export const MERCADOLIBRE_POLL_EVERY_MS = 60_000;

export interface MercadoLibrePollJobData {
  tenantId: string;
  channelId: string;
}

let queue: Queue<MercadoLibrePollJobData> | undefined;

function schedulerId(channelId: string): string {
  return `mercadolibre-poll-${channelId}`;
}

export function getMercadoLibrePollQueue(): Queue<MercadoLibrePollJobData> {
  if (!queue) {
    queue = new Queue<MercadoLibrePollJobData>(MERCADOLIBRE_POLL_QUEUE, {
      connection: {
        url: redisUrl(),
        maxRetriesPerRequest: null,
        connectTimeout: 2000,
        retryStrategy: (times: number) => (times > 2 ? null : Math.min(times * 200, 1000)),
      },
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 20, attempts: 1 },
    });
    queue.on('error', (error: Error) => {
      console.error('Cola mercadolibre-poll:', error.message);
    });
  }
  return queue;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('queue_timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function scheduleMercadoLibrePoll(data: MercadoLibrePollJobData): Promise<void> {
  await withTimeout(
    getMercadoLibrePollQueue().upsertJobScheduler(
      schedulerId(data.channelId),
      { every: MERCADOLIBRE_POLL_EVERY_MS },
      { name: 'poll', data, opts: { removeOnComplete: true, removeOnFail: 20, attempts: 1 } },
    ),
    4000,
  );
}

export async function unscheduleMercadoLibrePoll(channelId: string): Promise<void> {
  await withTimeout(getMercadoLibrePollQueue().removeJobScheduler(schedulerId(channelId)), 4000);
}

export async function closeMercadoLibrePollQueue(): Promise<void> {
  const current = queue;
  queue = undefined;
  await current?.close().catch(() => undefined);
}
