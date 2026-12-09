import { Queue } from 'bullmq';
import { redisUrl } from '../lib/redis';

export const WHATSAPP_CONNECT_QUEUE = 'whatsapp-connect';

export interface WhatsAppConnectJobData {
  tenantId: string;
  channelId: string;
  config: Record<string, unknown>;
}

export interface WhatsAppDisconnectJobData {
  tenantId: string;
  channelId: string;
}

export type WhatsAppQueueJobData = WhatsAppConnectJobData | WhatsAppDisconnectJobData;

let queue: Queue<WhatsAppQueueJobData> | undefined;

export function getWhatsAppConnectQueue(): Queue<WhatsAppQueueJobData> {
  if (!queue) {
    queue = new Queue<WhatsAppQueueJobData>(WHATSAPP_CONNECT_QUEUE, {
      connection: {
        url: redisUrl(),
        maxRetriesPerRequest: null,
        connectTimeout: 2000,
        retryStrategy: (times: number) => (times > 2 ? null : Math.min(times * 200, 1000)),
      },
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 50,
        attempts: 2,
        backoff: { type: 'exponential', delay: 5000 },
      },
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

/**
 * El jobId fijo evita arrancar dos veces el mismo canal mientras un job está en curso. Pero la cola
 * guarda los jobs terminados (fallidos sobre todo), y BullMQ ignora un add con un id que ya existe:
 * sin esto, después de un fallo nunca más se podía reintentar conectar o desconectar.
 */
async function removeFinishedJob(jobId: string): Promise<void> {
  const job = await getWhatsAppConnectQueue().getJob(jobId);
  if (!job) {
    return;
  }
  const state = await job.getState();
  if (state === 'failed' || state === 'completed') {
    await job.remove();
  }
}

export async function enqueueWhatsAppConnect(data: WhatsAppConnectJobData): Promise<void> {
  const connectQueue = getWhatsAppConnectQueue();
  const jobId = `whatsapp-connect-${data.channelId}`;
  try {
    await withTimeout(removeFinishedJob(jobId), 4000);
    await withTimeout(connectQueue.add('connect', data, { jobId }), 4000);
  } catch (error) {
    if (error instanceof Error && error.message.toLowerCase().includes('already exists')) {
      return;
    }
    throw error;
  }
}

export async function enqueueWhatsAppDisconnect(data: WhatsAppDisconnectJobData): Promise<void> {
  const connectQueue = getWhatsAppConnectQueue();
  const jobId = `whatsapp-disconnect-${data.channelId}`;
  try {
    await withTimeout(removeFinishedJob(jobId), 4000);
    await withTimeout(connectQueue.add('disconnect', data, { jobId }), 4000);
  } catch (error) {
    if (error instanceof Error && error.message.toLowerCase().includes('already exists')) {
      return;
    }
    throw error;
  }
}
