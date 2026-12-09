import { Queue } from 'bullmq';
import { redisUrl } from '../lib/redis';

export const STORE_NOTIFY_EMAIL_QUEUE = 'store-notify-email';
export const STORE_NOTIFY_WHATSAPP_QUEUE = 'store-notify-whatsapp';

export type StoreNotifyChannel = 'email' | 'whatsapp';

export type StoreNotifyEvent =
  | 'paid'
  | 'shipped'
  | 'ready_for_pickup'
  | 'delivered'
  | 'cancelled';

export interface StoreNotifyJobData {
  orderId: string;
  tenantId: string;
  event: StoreNotifyEvent;
  channel: StoreNotifyChannel;
}

/** Interfaz mínima para poder reemplazar la cola en tests. */
export type StoreNotifyQueueLike = {
  add: (
    name: string,
    data: StoreNotifyJobData,
    opts?: { jobId?: string; attempts?: number; backoff?: { type: string; delay: number } },
  ) => Promise<unknown>;
  close: () => Promise<void>;
  getJob: (jobId: string) => Promise<unknown>;
};

let emailQueue: StoreNotifyQueueLike | undefined;
let whatsappQueue: StoreNotifyQueueLike | undefined;

function createQueue(name: string): Queue<StoreNotifyJobData> {
  const queue = new Queue<StoreNotifyJobData>(name, {
    connection: {
      url: redisUrl(),
      maxRetriesPerRequest: null,
      connectTimeout: 2000,
      retryStrategy: (times: number) => (times > 2 ? null : Math.min(times * 200, 1000)),
    },
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: 20,
      attempts: 3,
      backoff: { type: 'exponential', delay: 30_000 },
    },
  });
  queue.on('error', (error: Error) => {
    console.error(`Cola ${name}:`, error.message);
  });
  return queue;
}

export function getStoreNotifyEmailQueue(): StoreNotifyQueueLike {
  if (!emailQueue) {
    emailQueue = createQueue(STORE_NOTIFY_EMAIL_QUEUE);
  }
  return emailQueue;
}

export function getStoreNotifyWhatsAppQueue(): StoreNotifyQueueLike {
  if (!whatsappQueue) {
    whatsappQueue = createQueue(STORE_NOTIFY_WHATSAPP_QUEUE);
  }
  return whatsappQueue;
}

/** Reemplaza las colas en tests (mismo patrón que setOrderPaymentFetch). */
export function setStoreNotifyEmailQueue(queue: StoreNotifyQueueLike | null): void {
  emailQueue = queue ?? undefined;
}

export function setStoreNotifyWhatsAppQueue(queue: StoreNotifyQueueLike | null): void {
  whatsappQueue = queue ?? undefined;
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

export function storeNotifyJobId(
  orderId: string,
  event: StoreNotifyEvent,
  channel: StoreNotifyChannel,
  resend?: boolean,
): string {
  // BullMQ no admite ':' en jobId custom (salvo 3 partes): usar '_'.
  const base = `${orderId}_${event}_${channel}`;
  return resend ? `${base}_${Date.now()}` : base;
}

export async function enqueueStoreNotifyJob(
  data: StoreNotifyJobData,
  options: { resend?: boolean } = {},
): Promise<void> {
  const queue =
    data.channel === 'email' ? getStoreNotifyEmailQueue() : getStoreNotifyWhatsAppQueue();
  const jobId = storeNotifyJobId(data.orderId, data.event, data.channel, options.resend);
  // BullMQ ignora en silencio un jobId duplicado (no lanza error).
  await withTimeout(
    queue.add('notify', data, {
      jobId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 30_000 },
    }),
    4000,
  );
}
