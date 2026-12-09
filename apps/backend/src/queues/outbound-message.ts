import { Queue } from 'bullmq';
import { redisUrl } from '../lib/redis';

export const OUTBOUND_WHATSAPP_QUEUE = 'outbound-whatsapp';
export const OUTBOUND_EMAIL_QUEUE = 'outbound-email';

export type OutboundChannel = 'whatsapp' | 'email';

export interface OutboundMessageJobData {
  messageId: string;
}

/** Interfaz mínima para poder reemplazar la cola en tests. */
export type OutboundQueueLike = {
  add: (
    name: string,
    data: OutboundMessageJobData,
    opts?: { jobId?: string; attempts?: number; backoff?: { type: string; delay: number } },
  ) => Promise<unknown>;
  close: () => Promise<void>;
  getJob: (jobId: string) => Promise<unknown>;
};

let whatsappQueue: OutboundQueueLike | undefined;
let emailQueue: OutboundQueueLike | undefined;

const DEFAULT_ATTEMPTS = 5;
const DEFAULT_BACKOFF_MS = 15_000;

function createQueue(name: string): Queue<OutboundMessageJobData> {
  const queue = new Queue<OutboundMessageJobData>(name, {
    connection: {
      url: redisUrl(),
      maxRetriesPerRequest: null,
      connectTimeout: 2000,
      retryStrategy: (times: number) => (times > 2 ? null : Math.min(times * 200, 1000)),
    },
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: 20,
      attempts: DEFAULT_ATTEMPTS,
      backoff: { type: 'exponential', delay: DEFAULT_BACKOFF_MS },
    },
  });
  queue.on('error', (error: Error) => {
    console.error(`Cola ${name}:`, error.message);
  });
  return queue;
}

export function getOutboundWhatsAppQueue(): OutboundQueueLike {
  if (!whatsappQueue) {
    whatsappQueue = createQueue(OUTBOUND_WHATSAPP_QUEUE);
  }
  return whatsappQueue;
}

export function getOutboundEmailQueue(): OutboundQueueLike {
  if (!emailQueue) {
    emailQueue = createQueue(OUTBOUND_EMAIL_QUEUE);
  }
  return emailQueue;
}

/** Reemplaza la cola del canal en tests. */
export function setOutboundQueue(
  channel: OutboundChannel,
  queue: OutboundQueueLike | null,
): void {
  if (channel === 'whatsapp') {
    whatsappQueue = queue ?? undefined;
  } else {
    emailQueue = queue ?? undefined;
  }
}

/** Cierra y limpia las colas reales (evita que los tests dejen el proceso colgado). */
export async function closeOutboundQueues(): Promise<void> {
  const queues = [whatsappQueue, emailQueue];
  whatsappQueue = undefined;
  emailQueue = undefined;
  await Promise.all(
    queues.map(async (queue) => {
      if (queue) {
        try {
          await queue.close();
        } catch {
          // ignorar errores al cerrar en teardown de tests
        }
      }
    }),
  );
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

/**
 * BullMQ no admite ':' en jobId custom.
 * Normal: messageId. Reintento manual: `${messageId}_retry_${Date.now()}`.
 */
export function outboundJobId(messageId: string, retry?: boolean): string {
  return retry ? `${messageId}_retry_${Date.now()}` : messageId;
}

export async function enqueueOutboundMessage(
  channel: OutboundChannel,
  messageId: string,
  options: { retry?: boolean } = {},
): Promise<void> {
  const queue = channel === 'whatsapp' ? getOutboundWhatsAppQueue() : getOutboundEmailQueue();
  const jobId = outboundJobId(messageId, options.retry);
  await withTimeout(
    queue.add('send', { messageId }, {
      jobId,
      attempts: DEFAULT_ATTEMPTS,
      backoff: { type: 'exponential', delay: DEFAULT_BACKOFF_MS },
    }),
    4000,
  );
}
