import { Queue } from 'bullmq';
import { redisUrl } from '../lib/redis';

export const TELEGRAM_POLL_QUEUE = 'telegram-poll';
export const TELEGRAM_POLL_EVERY_MS = 6_000;

export interface TelegramPollJobData {
  tenantId: string;
  channelId: string;
}

let queue: Queue<TelegramPollJobData> | undefined;

function schedulerId(tenantId: string): string {
  return `telegram-poll-${Buffer.from(tenantId, 'utf8').toString('hex')}`;
}

export function getTelegramPollQueue(): Queue<TelegramPollJobData> {
  if (!queue) {
    queue = new Queue<TelegramPollJobData>(TELEGRAM_POLL_QUEUE, {
      connection: {
        url: redisUrl(),
        maxRetriesPerRequest: null,
        connectTimeout: 2000,
        retryStrategy: (times: number) => (times > 2 ? null : Math.min(times * 200, 1000)),
      },
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 20,
        attempts: 1,
      },
    });
    queue.on('error', (error: Error) => {
      console.error('Cola telegram-poll:', error.message);
    });
  }
  return queue;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('queue_timeout'));
    }, ms);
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

export function isQueueUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  return (
    message.includes('queue_timeout') ||
    message.includes('econnrefused') ||
    message.includes('redis') ||
    message.includes('connection') ||
    message.includes('stream') ||
    message.includes('timeout') ||
    message.includes('timed out')
  );
}

export async function scheduleTelegramPoll(data: TelegramPollJobData): Promise<void> {
  const pollQueue = getTelegramPollQueue();
  await withTimeout(
    pollQueue.upsertJobScheduler(
      schedulerId(data.tenantId),
      { every: TELEGRAM_POLL_EVERY_MS },
      {
        name: 'poll',
        data,
        opts: {
          removeOnComplete: true,
          removeOnFail: 20,
          attempts: 1,
        },
      },
    ),
    4000,
  );
}

export async function unscheduleTelegramPoll(tenantId: string): Promise<void> {
  const pollQueue = getTelegramPollQueue();
  await withTimeout(pollQueue.removeJobScheduler(schedulerId(tenantId)), 4000);
}
