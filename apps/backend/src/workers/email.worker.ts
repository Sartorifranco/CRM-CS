import 'dotenv/config';
import { Worker } from 'bullmq';
import { prisma } from '../db/prisma';
import { redisUrl } from '../lib/redis';
import { EMAIL_POLL_QUEUE, type EmailPollJobData } from '../queues/email';
import { TELEGRAM_POLL_QUEUE, type TelegramPollJobData } from '../queues/telegram';
import { MERCADOLIBRE_POLL_QUEUE, type MercadoLibrePollJobData } from '../queues/mercadolibre';
import {
  STORE_NOTIFY_EMAIL_QUEUE,
  type StoreNotifyJobData,
} from '../queues/store-notify';
import {
  OUTBOUND_EMAIL_QUEUE,
  type OutboundMessageJobData,
} from '../queues/outbound-message';
import { emailAdapter } from '../channels/email/EmailAdapter';
import { pollTelegramChannel } from '../channels/telegram/poll';
import { pollMercadoLibreChannel } from '../channels/mercadolibre/poll';
import { registerMessageRouter } from '../channels/message-router';
import { startAiReplyWorker } from './ai-reply.worker';
import { startCampaignWorker } from './campaign.worker';
import { processOutboundMessageJob } from './outbound-message';
import { processOrderPaymentsCycle } from '../products/ecommerce/order-payment';
import { processStoreNotifyJob } from '../products/ecommerce/order-notifications';
import { processBillingCycle } from '../platform/billing-sync';

registerMessageRouter();

const ORDER_PAYMENTS_INTERVAL_MS = 2 * 60 * 1000;
const BILLING_INTERVAL_MS = 10 * 60 * 1000;

const orderPaymentsTimer = setInterval(() => {
  void processOrderPaymentsCycle().catch((error) => {
    console.error(
      'Ciclo de pagos de pedidos falló',
      error instanceof Error ? error.message : error,
    );
  });
}, ORDER_PAYMENTS_INTERVAL_MS);
// No mantener el proceso vivo solo por el timer (BullMQ ya lo hace).
orderPaymentsTimer.unref?.();

const billingTimer = setInterval(() => {
  void processBillingCycle().catch((error) => {
    console.error(
      'Ciclo de billing falló',
      error instanceof Error ? error.message : error,
    );
  });
}, BILLING_INTERVAL_MS);
billingTimer.unref?.();

const worker = new Worker<EmailPollJobData>(
  EMAIL_POLL_QUEUE,
  async (job) => {
    const tenantId = job.data?.tenantId;
    const channelId = job.data?.channelId;
    if (!tenantId || !channelId) {
      throw new Error('Job de email incompleto');
    }
    await emailAdapter.poll(job.data);
  },
  {
    connection: {
      url: redisUrl(),
      maxRetriesPerRequest: null,
    },
    concurrency: 5,
  },
);

worker.on('failed', (job, error) => {
  console.error(`email-poll job ${job?.id ?? 'desconocido'} falló`, error);
});

const telegramWorker = new Worker<TelegramPollJobData>(
  TELEGRAM_POLL_QUEUE,
  async (job) => {
    const tenantId = job.data?.tenantId;
    const channelId = job.data?.channelId;
    if (!tenantId || !channelId) {
      console.error('Job de telegram incompleto');
      return;
    }
    try {
      await pollTelegramChannel({ tenantId, channelId });
    } catch (error) {
      console.error(
        'telegram-poll no pudo completar el ciclo',
        error instanceof Error ? error.message : error,
      );
    }
  },
  {
    connection: {
      url: redisUrl(),
      maxRetriesPerRequest: null,
    },
    concurrency: 1,
  },
);

telegramWorker.on('failed', (job, error) => {
  console.error(`telegram-poll job ${job?.id ?? 'desconocido'} falló`, error);
});
telegramWorker.on('error', (error: Error) => {
  console.error('Worker telegram-poll:', error.message);
});

const storeNotifyEmailWorker = new Worker<StoreNotifyJobData>(
  STORE_NOTIFY_EMAIL_QUEUE,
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

storeNotifyEmailWorker.on('failed', (job, error) => {
  console.error(`store-notify-email job ${job?.id ?? 'desconocido'} falló`, error);
});
storeNotifyEmailWorker.on('error', (error: Error) => {
  console.error('Worker store-notify-email:', error.message);
});

const outboundEmailWorker = new Worker<OutboundMessageJobData>(
  OUTBOUND_EMAIL_QUEUE,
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

outboundEmailWorker.on('failed', (job, error) => {
  console.error(`outbound-email job ${job?.id ?? 'desconocido'} falló`, error);
});
outboundEmailWorker.on('error', (error: Error) => {
  console.error('Worker outbound-email:', error.message);
});

// Mercado Libre: preguntas y mensajes de postventa, de a una cuenta por vez.
const mercadoLibreWorker = new Worker<MercadoLibrePollJobData>(
  MERCADOLIBRE_POLL_QUEUE,
  async (job) => {
    const tenantId = job.data?.tenantId;
    const channelId = job.data?.channelId;
    if (!tenantId || !channelId) {
      console.error('Job de mercadolibre incompleto');
      return;
    }
    try {
      await pollMercadoLibreChannel({ tenantId, channelId });
    } catch (error) {
      console.error(
        'mercadolibre-poll no pudo completar el ciclo',
        error instanceof Error ? error.message : error,
      );
    }
  },
  {
    connection: {
      url: redisUrl(),
      maxRetriesPerRequest: null,
    },
    concurrency: 1,
  },
);

mercadoLibreWorker.on('error', (error: Error) => {
  console.error('Worker mercadolibre-poll:', error.message);
});

const aiReplyWorker = startAiReplyWorker('email');
const telegramAiReplyWorker = startAiReplyWorker('telegram');
const mercadoLibreAiReplyWorker = startAiReplyWorker('mercadolibre');
const campaignWorker = startCampaignWorker();

let shuttingDown = false;

async function shutdown(): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  clearInterval(orderPaymentsTimer);
  clearInterval(billingTimer);
  await campaignWorker.close();
  await telegramAiReplyWorker.close();
  await mercadoLibreAiReplyWorker.close();
  await mercadoLibreWorker.close();
  await aiReplyWorker.close();
  await outboundEmailWorker.close();
  await storeNotifyEmailWorker.close();
  await telegramWorker.close();
  await worker.close();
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
  'Worker de email escuchando email-poll, telegram-poll, mercadolibre-poll, campaign-send, store-notify-email y outbound-email; ciclo de pedidos cada 2 min; billing cada 10 min',
);
