import 'dotenv/config';
import { Worker, type Job } from 'bullmq';
import { prisma } from '../db/prisma';
import { publicAppUrl } from '../lib/system-mailer';
import { redisUrl } from '../lib/redis';
import { emailAdapter } from '../channels/email/EmailAdapter';
import { CAMPAIGN_SEND_QUEUE, type CampaignSendJobData } from '../queues/campaign';

/** Pausa entre envíos SMTP para no disparar límites del proveedor del tenant. */
const SEND_PAUSE_MS = 2_000;

export interface CampaignSendDependencies {
  sendMessage?: (
    tenantId: string,
    externalContactId: string,
    content: string,
    subjectOverride?: string,
  ) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

function isDirectRun(): boolean {
  return process.argv.slice(1).some((entry) => /(^|[/\\])campaign\.worker\.(ts|js)$/.test(entry));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function defaultSendMessage(
  tenantId: string,
  externalContactId: string,
  content: string,
  subjectOverride?: string,
): Promise<void> {
  await emailAdapter.ensureConnectedSmtp(tenantId);
  await emailAdapter.sendMessage(tenantId, externalContactId, content, subjectOverride);
}

export function renderCampaignEmail(template: string, displayName: string, unsubscribeToken: string): string {
  // {{nombre}} es la variable que muestra la UI; {{name}} sigue andando en campañas viejas.
  const body = template.replaceAll('{{nombre}}', displayName).replaceAll('{{name}}', displayName);
  const link = `${publicAppUrl()}/unsubscribe/${unsubscribeToken}`;
  return `${body}\n\nSi no querés recibir más emails, date de baja: ${link}`;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : 'No se pudo enviar el email';
  const clean = message.replace(/[\r\n]+/g, ' ').trim();
  return (clean || 'No se pudo enviar el email').slice(0, 500);
}

async function emailChannelConnected(tenantId: string): Promise<boolean> {
  const channel = await prisma.channel.findFirst({
    where: { tenantId, type: 'email', status: 'connected' },
    select: { id: true },
  });
  return channel !== null;
}

async function markPendingFailed(tenantId: string, campaignId: string, error: string): Promise<void> {
  await prisma.campaignRecipient.updateMany({
    where: { tenantId, campaignId, status: 'pending' },
    data: { status: 'failed', error },
  });
}

async function markCompleted(tenantId: string, campaignId: string): Promise<void> {
  await prisma.campaign.updateMany({
    where: { id: campaignId, tenantId, status: 'sending' },
    data: { status: 'completed' },
  });
}

export async function processCampaignSend(
  data: CampaignSendJobData,
  dependencies: CampaignSendDependencies = {},
): Promise<void> {
  const sendMessage = dependencies.sendMessage ?? defaultSendMessage;
  const sleep = dependencies.sleep ?? defaultSleep;
  const { tenantId, campaignId } = data;
  if (!tenantId || !campaignId) {
    throw new Error('Job de campaña incompleto');
  }

  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, tenantId },
  });
  if (!campaign || campaign.status !== 'sending') {
    return;
  }

  const pending = await prisma.campaignRecipient.findMany({
    where: { campaignId, tenantId, status: 'pending' },
    orderBy: { email: 'asc' },
  });

  if (!(await emailChannelConnected(tenantId))) {
    await markPendingFailed(tenantId, campaignId, 'canal_desconectado');
    await markCompleted(tenantId, campaignId);
    return;
  }

  let sentOne = false;
  for (const recipient of pending) {
    const stillPending = await prisma.campaignRecipient.findFirst({
      where: { id: recipient.id, tenantId, status: 'pending' },
    });
    if (!stillPending) {
      continue;
    }

    const suppressed = await prisma.emailSuppression.findUnique({
      where: { tenantId_email: { tenantId, email: stillPending.email } },
      select: { id: true },
    });
    if (suppressed) {
      await prisma.campaignRecipient.updateMany({
        where: { id: stillPending.id, tenantId, status: 'pending' },
        data: { status: 'unsubscribed' },
      });
      continue;
    }

    if (sentOne) {
      await sleep(SEND_PAUSE_MS);
    }
    sentOne = true;

    const displayName = stillPending.name?.trim() || stillPending.email;
    const content = renderCampaignEmail(campaign.bodyTemplate, displayName, stillPending.unsubscribeToken);
    try {
      await sendMessage(tenantId, stillPending.email, content, campaign.subject);
    } catch (error) {
      await prisma.campaignRecipient.updateMany({
        where: { id: stillPending.id, tenantId, status: 'pending' },
        data: { status: 'failed', error: errorText(error) },
      });
      continue;
    }

    await prisma.campaignRecipient.updateMany({
      where: { id: stillPending.id, tenantId, status: 'pending' },
      data: { status: 'sent', sentAt: new Date(), error: null },
    });
  }

  await markCompleted(tenantId, campaignId);
  console.log(`Campaña ${campaignId}: envío terminado`);
}

async function finalizeInterruptedCampaign(tenantId: string, campaignId: string, error: unknown): Promise<void> {
  try {
    await markPendingFailed(tenantId, campaignId, errorText(error));
    await markCompleted(tenantId, campaignId);
  } catch (finalizeError) {
    console.error(`No se pudo cerrar la campaña ${campaignId} después de un fallo`, finalizeError);
  }
}

export function startCampaignWorker(): Worker<CampaignSendJobData> {
  const worker = new Worker<CampaignSendJobData>(
    CAMPAIGN_SEND_QUEUE,
    async (job: Job<CampaignSendJobData>) => {
      await processCampaignSend(job.data);
    },
    {
      connection: {
        url: redisUrl(),
        maxRetriesPerRequest: null,
      },
      concurrency: 1,
      lockDuration: 120_000,
    },
  );

  worker.on('failed', (job, error) => {
    console.error(`campaign-send job ${job?.id ?? 'desconocido'} falló`, error);
    if (!job) {
      return;
    }
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      return;
    }
    void finalizeInterruptedCampaign(job.data.tenantId, job.data.campaignId, error);
  });
  worker.on('error', (error: Error) => {
    console.error('Worker campaign-send:', error.message);
  });

  console.log('Worker de campañas escuchando la cola campaign-send');
  return worker;
}

if (isDirectRun()) {
  const campaignWorker = startCampaignWorker();
  let shuttingDown = false;

  async function shutdown(): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await campaignWorker.close();
    await prisma.$disconnect();
    process.exit(0);
  }

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}
