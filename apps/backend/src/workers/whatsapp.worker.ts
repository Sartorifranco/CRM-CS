import 'dotenv/config';
import { Worker } from 'bullmq';
import { prisma } from '../db/prisma';
import { redisUrl } from '../lib/redis';
import { WHATSAPP_CONNECT_QUEUE, WhatsAppQueueJobData } from '../queues/whatsapp';
import {
  STORE_NOTIFY_WHATSAPP_QUEUE,
  type StoreNotifyJobData,
} from '../queues/store-notify';
import {
  OUTBOUND_WHATSAPP_QUEUE,
  type OutboundMessageJobData,
} from '../queues/outbound-message';
import { closeQrRedis } from '../channels/whatsapp/qrStore';
import { whatsAppAdapter } from '../channels/whatsapp/WhatsAppAdapter';
import { registerMessageRouter } from '../channels/message-router';
import { startAiReplyWorker } from './ai-reply.worker';
import { processOutboundMessageJob } from './outbound-message';
import { processStoreNotifyJob } from '../products/ecommerce/order-notifications';

function asConfig(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

registerMessageRouter();

const worker = new Worker<WhatsAppQueueJobData>(
  WHATSAPP_CONNECT_QUEUE,
  async (job) => {
    const tenantId = job.data.tenantId;
    const channelId = job.data.channelId;
    if (!tenantId || !channelId) {
      throw new Error('Job de WhatsApp incompleto');
    }

    if (job.name === 'disconnect') {
      await whatsAppAdapter.disconnectChannel(channelId);
      return;
    }

    if (job.name !== 'connect') {
      throw new Error(`Job de WhatsApp desconocido: ${job.name}`);
    }

    try {
      await whatsAppAdapter.connect(tenantId, {
        ...asConfig('config' in job.data ? job.data.config : undefined),
        channelId,
      });
    } catch (error) {
      await prisma.channel.updateMany({
        where: { id: channelId, tenantId },
        data: { status: 'error' },
      });
      throw error;
    }
  },
  {
    connection: {
      url: redisUrl(),
      maxRetriesPerRequest: null,
    },
    concurrency: 10,
    lockDuration: 300_000,
  },
);

worker.on('failed', (job, error) => {
  console.error(`whatsapp-connect job ${job?.id ?? 'desconocido'} falló`, error);
});

const storeNotifyWhatsAppWorker = new Worker<StoreNotifyJobData>(
  STORE_NOTIFY_WHATSAPP_QUEUE,
  async (job) => {
    await processStoreNotifyJob(job);
  },
  {
    connection: {
      url: redisUrl(),
      maxRetriesPerRequest: null,
    },
    concurrency: 5,
  },
);

storeNotifyWhatsAppWorker.on('failed', (job, error) => {
  console.error(`store-notify-whatsapp job ${job?.id ?? 'desconocido'} falló`, error);
});
storeNotifyWhatsAppWorker.on('error', (error: Error) => {
  console.error('Worker store-notify-whatsapp:', error.message);
});

const outboundWhatsAppWorker = new Worker<OutboundMessageJobData>(
  OUTBOUND_WHATSAPP_QUEUE,
  async (job) => {
    await processOutboundMessageJob(job);
  },
  {
    connection: {
      url: redisUrl(),
      maxRetriesPerRequest: null,
    },
    concurrency: 5,
  },
);

outboundWhatsAppWorker.on('failed', (job, error) => {
  console.error(`outbound-whatsapp job ${job?.id ?? 'desconocido'} falló`, error);
});
outboundWhatsAppWorker.on('error', (error: Error) => {
  console.error('Worker outbound-whatsapp:', error.message);
});

const aiReplyWorker = startAiReplyWorker('whatsapp');

void whatsAppAdapter.restoreSessions().catch((error: unknown) => {
  console.error('No se pudieron restaurar las sesiones de WhatsApp', error);
});

let shuttingDown = false;

async function shutdown(): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await aiReplyWorker.close();
  await outboundWhatsAppWorker.close();
  await storeNotifyWhatsAppWorker.close();
  await worker.close();
  await whatsAppAdapter.shutdown();
  await closeQrRedis();
  await prisma.$disconnect();
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});

console.log(
  'Worker de WhatsApp escuchando whatsapp-connect, store-notify-whatsapp y outbound-whatsapp',
);
