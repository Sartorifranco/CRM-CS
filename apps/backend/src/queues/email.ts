import { Queue } from 'bullmq';
import { redisUrl } from '../lib/redis';

export const EMAIL_POLL_QUEUE = 'email-poll';
export const EMAIL_POLL_EVERY_MS = 45_000;

export interface EmailPollConfig {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  user: string;
  password: string;
}

export interface EmailPollJobData {
  tenantId: string;
  channelId: string;
  startUid: number;
  uidValidity: string;
  config: EmailPollConfig;
}

let queue: Queue<EmailPollJobData> | undefined;

function schedulerId(tenantId: string): string {
  return `email-poll-${Buffer.from(tenantId, 'utf8').toString('hex')}`;
}

export function getEmailPollQueue(): Queue<EmailPollJobData> {
  if (!queue) {
    queue = new Queue<EmailPollJobData>(EMAIL_POLL_QUEUE, {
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
      console.error('Cola email-poll:', error.message);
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

export async function scheduleEmailPoll(data: EmailPollJobData): Promise<void> {
  const pollQueue = getEmailPollQueue();
  await withTimeout(
    pollQueue.upsertJobScheduler(
      schedulerId(data.tenantId),
      { every: EMAIL_POLL_EVERY_MS },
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

export async function unscheduleEmailPoll(tenantId: string): Promise<void> {
  const pollQueue = getEmailPollQueue();
  await withTimeout(pollQueue.removeJobScheduler(schedulerId(tenantId)), 4000);
}
