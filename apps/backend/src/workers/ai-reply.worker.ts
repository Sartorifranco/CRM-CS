import 'dotenv/config';
import { DelayedError, UnrecoverableError, Worker, type Job } from 'bullmq';
import { Prisma, type ChannelType } from '@prisma/client';
import { AIEngineService, type GenerateReplyResult } from '../ai/AIEngineService';
import { warnTrialAiProviderOnce } from '../ai/openai-compatible';
import { emailAdapter } from '../channels/email/EmailAdapter';
import { telegramAdapter } from '../channels/telegram/TelegramAdapter';
import { mercadoLibreAdapter } from '../channels/mercadolibre/MercadoLibreAdapter';
import { webChatAdapter } from '../channels/webchat/WebChatAdapter';
import { whatsAppAdapter } from '../channels/whatsapp/WhatsAppAdapter';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { notifyEscalation } from '../lib/escalation-notifier';
import { redisUrl } from '../lib/redis';
import { startOfMonthArgentina } from '../platform/plans';
import { hasProductAccess } from '../platform/products';
import {
  aiConversationsLimitForTenant,
  conversationHadBotThisMonth,
  countAiConversationsThisMonth,
} from '../platform/usage';
import { AI_REPLY_QUEUE, type AiReplyJobData } from '../queues/ai-reply';

// Los workers comparten la cola y un job puede caer en el que no maneja ese canal: se devuelve
// rápido para que la respuesta no demore. En total se insiste durante un minuto.
const DEFERRAL_DELAY_MS = 500;
const MAX_DEFERRALS = 120;

/** Tope de respuestas de IA en un mismo chat por hora: corta bucles entre bots y abuso. */
export const MAX_AI_REPLIES_PER_CONVERSATION_HOUR = 25;
/**
 * El plan cuenta conversaciones, pero cada respuesta es una llamada paga. Este tope mensual de
 * respuestas (cupo × 20) evita que unas pocas conversaciones eternas gasten sin límite.
 */
export const MAX_AI_REPLIES_PER_PLAN_CONVERSATION = 20;

export type AiReplyScope = 'all' | 'whatsapp' | 'email' | 'telegram' | 'mercadolibre';

interface AiReplyDependencies {
  generateReply?: (conversationId: string) => Promise<GenerateReplyResult>;
}

type DeliverableConversation = {
  id: string;
  tenantId: string;
  channel: { id: string; type: ChannelType; config: Prisma.JsonValue };
  contact: { externalId: string | null };
};

function isDirectRun(): boolean {
  return process.argv.slice(1).some((entry) => /(^|[/\\])ai-reply\.worker\.(ts|js)$/.test(entry));
}

function configRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function isEscalation(
  result: GenerateReplyResult,
): result is { escalate: true; reason: string; handoffMessage?: string } {
  return 'escalate' in result && result.escalate === true;
}

function isRequiresApproval(
  result: GenerateReplyResult,
): result is { requiresApproval: true; reply: string } {
  return 'requiresApproval' in result && result.requiresApproval === true;
}

async function defer(job: Job<AiReplyJobData>, token: string | undefined): Promise<never> {
  const deferrals = (job.data.deferrals ?? 0) + 1;
  if (deferrals > MAX_DEFERRALS || !token) {
    throw new Error('No hay un proceso con el canal conectado para enviar la respuesta de IA');
  }
  await job.updateData({ ...job.data, deferrals });
  await job.moveToDelayed(Date.now() + DEFERRAL_DELAY_MS, token);
  throw new DelayedError();
}

async function hasNewerContactMessage(conversationId: string, messageId: string | undefined): Promise<boolean> {
  if (!messageId) {
    return false;
  }
  const trigger = await prisma.message.findUnique({
    where: { id: messageId },
    select: { createdAt: true },
  });
  if (!trigger) {
    return false;
  }
  const newer = await prisma.message.findFirst({
    where: {
      conversationId,
      sender: 'contact',
      createdAt: { gt: trigger.createdAt },
    },
    select: { id: true },
  });
  return newer !== null;
}

async function deliver(conversation: DeliverableConversation, content: string): Promise<void> {
  const externalId = conversation.contact.externalId;
  if (!externalId) {
    throw new Error('El contacto no tiene identificador de canal para enviar la respuesta');
  }
  if (conversation.channel.type === 'whatsapp') {
    await whatsAppAdapter.sendFromChannel(conversation.channel.id, externalId, content);
    return;
  }
  if (conversation.channel.type === 'webchat') {
    // El mensaje ya quedó en la tabla Message. El widget lo levanta en el próximo polling.
    await webChatAdapter.sendMessage(conversation.tenantId, externalId, content);
    return;
  }
  if (conversation.channel.type === 'telegram') {
    await telegramAdapter.sendMessage(conversation.tenantId, externalId, content);
    return;
  }
  if (conversation.channel.type === 'mercadolibre') {
    await mercadoLibreAdapter.sendFromChannel(conversation.tenantId, conversation.channel.id, externalId, content);
    return;
  }

  try {
    await emailAdapter.sendMessage(conversation.tenantId, externalId, content);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('no está conectado')) {
      throw error;
    }
    await emailAdapter.connect(conversation.tenantId, {
      ...configRecord(conversation.channel.config),
      channelId: conversation.channel.id,
    });
    await emailAdapter.sendMessage(conversation.tenantId, externalId, content);
  }
}

async function saveAndSend(conversation: DeliverableConversation, reply: string): Promise<void> {
  const created = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      tenantId: conversation.tenantId,
      direction: 'out',
      sender: 'bot',
      content: reply,
      contentType: 'text',
    },
  });
  try {
    await deliver(conversation, reply);
  } catch (error) {
    await prisma.message.delete({ where: { id: created.id } }).catch((deleteError: unknown) => {
      console.error('No se pudo borrar la respuesta de IA no enviada', deleteError);
    });
    throw error;
  }
  await prisma.conversation
    .update({
      where: { id: conversation.id },
      data: { lastMessageAt: new Date() },
    })
    .catch((error: unknown) => {
      console.error('No se pudo actualizar lastMessageAt', error);
    });
}

export async function processAiReplyJob(
  job: Job<AiReplyJobData>,
  token: string | undefined,
  scope: AiReplyScope,
  dependencies: AiReplyDependencies = {},
): Promise<void> {
  const generateReply =
    dependencies.generateReply ??
    ((conversationId: string) => AIEngineService.generateReply(conversationId));
  const conversationId = job.data?.conversationId;
  if (!conversationId) {
    throw new UnrecoverableError('Job de ai-reply incompleto');
  }

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { channel: true, contact: true },
  });
  if (!conversation) {
    throw new UnrecoverableError(`Conversación no encontrada: ${conversationId}`);
  }
  if (conversation.status !== 'bot') {
    return;
  }
  if (scope !== 'all' && conversation.channel.type !== scope) {
    await defer(job, token);
  }
  if (conversation.channel.type === 'whatsapp') {
    const status = await whatsAppAdapter.getChannelStatus(conversation.channel.id);
    if (status !== 'connected') {
      await defer(job, token);
    }
  }
  if (await hasNewerContactMessage(conversationId, job.data.messageId)) {
    return;
  }

  if (!(await hasProductAccess(conversation.tenantId, 'crm'))) {
    console.log(`ai-reply ${conversationId}: CRM inactivo, no se responde`);
    return;
  }

  const limitReason = await replyLimitReason(conversationId, conversation.tenantId);
  if (limitReason) {
    await escalateAndNotify(conversationId, conversation.tenantId, limitReason);
    return;
  }

  const alreadyCounted = await conversationHadBotThisMonth(conversationId, conversation.tenantId);
  if (!alreadyCounted) {
    const [used, limit] = await Promise.all([
      countAiConversationsThisMonth(conversation.tenantId),
      aiConversationsLimitForTenant(conversation.tenantId),
    ]);
    if (limit > 0 && used >= limit) {
      const escalated = await markEscalated(conversationId, conversation.tenantId, 'cupo_ia');
      if (escalated) {
        console.log(`ai-reply ${conversationId}: escaló (cupo_ia)`);
        await notifyEscalation(conversationId, 'cupo_ia').catch((error: unknown) => {
          console.error(`No se pudo notificar la escalada de ${conversationId}`, error);
        });
      }
      return;
    }
  }

  const result = await generateReply(conversationId);
  if (await hasNewerContactMessage(conversationId, job.data.messageId)) {
    return;
  }

  if (isEscalation(result)) {
    // Con auto_resolve, el mensaje de handoff de la IA se envía antes de marcar la derivación.
    const handoff = result.handoffMessage?.trim();
    if (handoff) {
      const profile = conversation.agentProfileId
        ? await prisma.agentProfile.findFirst({
            where: { id: conversation.agentProfileId, tenantId: conversation.tenantId },
            select: { autonomyLevel: true },
          })
        : null;
      if (profile?.autonomyLevel === 'auto_resolve') {
        const current = await prisma.conversation.findUnique({
          where: { id: conversationId },
          select: { status: true },
        });
        if (current?.status === 'bot') {
          await saveAndSend(conversation, handoff);
        }
      }
    }

    const escalated = await markEscalated(conversationId, conversation.tenantId, result.reason);
    if (escalated) {
      console.log(`ai-reply ${conversationId}: escaló (${result.reason})`);
      await notifyEscalation(conversationId, result.reason).catch((error: unknown) => {
        console.error(`No se pudo notificar la escalada de ${conversationId}`, error);
      });
    }
    return;
  }

  if (isRequiresApproval(result)) {
    await prisma.pendingAiReply.upsert({
      where: { conversationId },
      create: {
        tenantId: conversation.tenantId,
        conversationId,
        agentProfileId: conversation.agentProfileId,
        content: result.reply,
      },
      update: {
        agentProfileId: conversation.agentProfileId,
        content: result.reply,
        createdAt: new Date(),
      },
    });
    const escalated = await markEscalated(conversationId, conversation.tenantId, 'requiere_aprobacion');
    if (escalated) {
      console.log(`ai-reply ${conversationId}: respuesta pendiente de aprobación`);
    }
    return;
  }

  const current = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { status: true },
  });
  if (!current || current.status !== 'bot') {
    return;
  }

  await saveAndSend(conversation, result.reply);
  console.log(`ai-reply ${conversationId}: respuesta enviada por ${conversation.channel.type}`);
}

async function replyLimitReason(conversationId: string, tenantId: string): Promise<string | null> {
  const lastHour = await prisma.message.count({
    where: {
      conversationId,
      tenantId,
      sender: 'bot',
      createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
    },
  });
  if (lastHour >= MAX_AI_REPLIES_PER_CONVERSATION_HOUR) {
    return 'tope_mensajes';
  }
  const limit = await aiConversationsLimitForTenant(tenantId);
  if (limit > 0) {
    const month = await prisma.message.count({
      where: { tenantId, sender: 'bot', createdAt: { gte: startOfMonthArgentina() } },
    });
    if (month >= limit * MAX_AI_REPLIES_PER_PLAN_CONVERSATION) {
      return 'cupo_ia';
    }
  }
  return null;
}

async function escalateAndNotify(conversationId: string, tenantId: string, reason: string): Promise<void> {
  if (!(await markEscalated(conversationId, tenantId, reason))) {
    return;
  }
  console.log(`ai-reply ${conversationId}: escaló (${reason})`);
  await notifyEscalation(conversationId, reason).catch((error: unknown) => {
    console.error(`No se pudo notificar la escalada de ${conversationId}`, error);
  });
}

/**
 * Se agotaron los intentos de contestar. Sin esto la conversación seguía figurando "con la IA" y
 * el cliente quedaba esperando sin que nadie se enterara.
 */
export async function escalateFailedReply(conversationId: string): Promise<void> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { tenantId: true },
  });
  if (conversation) {
    await escalateAndNotify(conversationId, conversation.tenantId, 'error_envio');
  }
}

async function markEscalated(conversationId: string, tenantId: string, reason: string): Promise<boolean> {
  const updated = await prisma.conversation.updateMany({
    where: { id: conversationId, status: 'bot' },
    data: {
      status: 'needs_human',
      escalationReason: reason,
      escalatedAt: new Date(),
    },
  });
  if (updated.count === 0) {
    return false;
  }
  await recordAudit({
    tenantId,
    actorUserId: null,
    action: 'conversation.escalated',
    entityType: 'conversation',
    entityId: conversationId,
    metadata: { reason },
  });
  return true;
}

export function startAiReplyWorker(scope: AiReplyScope): Worker<AiReplyJobData> {
  const worker = new Worker<AiReplyJobData>(
    AI_REPLY_QUEUE,
    async (job, token) => {
      await processAiReplyJob(job, token, scope);
    },
    {
      connection: {
        url: redisUrl(),
        maxRetriesPerRequest: null,
      },
      concurrency: 1,
      lockDuration: 60_000,
    },
  );

  worker.on('failed', (job, error) => {
    console.error(`ai-reply job ${job?.id ?? 'desconocido'} falló`, error);
    const conversationId = job?.data?.conversationId;
    if (!job || !conversationId || job.attemptsMade < (job.opts.attempts ?? 1)) {
      return;
    }
    void escalateFailedReply(conversationId).catch((escalationError: unknown) => {
      console.error(`No se pudo derivar la conversación ${conversationId}`, escalationError);
    });
  });
  worker.on('error', (error: Error) => {
    console.error('Worker ai-reply:', error.message);
  });

  console.log(`Worker de IA escuchando la cola ai-reply (${scope})`);
  return worker;
}

if (isDirectRun()) {
  warnTrialAiProviderOnce();
  const aiWorker = startAiReplyWorker('all');
  let shuttingDown = false;

  async function shutdown(): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await aiWorker.close();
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
