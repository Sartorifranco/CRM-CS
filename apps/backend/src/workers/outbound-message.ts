import { UnrecoverableError, type Job } from 'bullmq';
import type { ChannelType } from '@prisma/client';
import { sendTenantEmail } from '../channels/email/send-tenant-email';
import { whatsAppAdapter } from '../channels/whatsapp/WhatsAppAdapter';
import { prisma } from '../db/prisma';
import type { OutboundMessageJobData } from '../queues/outbound-message';

function truncateDeliveryError(message: string, max = 500): string {
  const clean = message.replace(/[\r\n]+/g, ' ').trim();
  return (clean || 'No se pudo enviar el mensaje').slice(0, max);
}

export interface OutboundMessageDependencies {
  /** channelId: el número por el que entró la conversación. */
  sendWhatsApp?: (tenantId: string, to: string, content: string, channelId: string) => Promise<void>;
  sendEmail?: (
    tenantId: string,
    to: string,
    content: string,
    subject?: string,
  ) => Promise<void>;
  /** ¿Existe un canal de ese tipo para el tenant? (inyectable para tests) */
  hasChannel?: (tenantId: string, type: 'whatsapp' | 'email') => Promise<boolean>;
}

async function defaultHasChannel(tenantId: string, type: 'whatsapp' | 'email'): Promise<boolean> {
  const channel = await prisma.channel.findFirst({
    where: { tenantId, type },
    select: { id: true },
  });
  return channel !== null;
}

async function markFailed(messageId: string, tenantId: string, error: string): Promise<void> {
  await prisma.message.updateMany({
    where: { id: messageId, tenantId },
    data: {
      deliveryStatus: 'failed',
      deliveryError: truncateDeliveryError(error),
    },
  });
}

/**
 * Procesa un mensaje saliente humano encolado para WhatsApp o email.
 *
 * Si el worker cae entre el envío real y el update a `sent`, el reintento puede
 * duplicar el mensaje en el canal: aceptado (no hay idempotencia en el adapter).
 */
export async function processOutboundMessageJob(
  job: Pick<Job<OutboundMessageJobData>, 'data' | 'attemptsMade' | 'opts'>,
  deps: OutboundMessageDependencies = {},
): Promise<void> {
  const messageId = job.data?.messageId;
  if (!messageId) {
    throw new UnrecoverableError('Job de outbound-message incompleto');
  }

  const message = await prisma.message.findFirst({
    where: { id: messageId },
    select: {
      id: true,
      tenantId: true,
      content: true,
      direction: true,
      sender: true,
      deliveryStatus: true,
      deliverySubject: true,
      conversation: {
        select: {
          channel: { select: { id: true, type: true } },
          contact: { select: { externalId: true } },
        },
      },
    },
  });

  if (!message) {
    throw new UnrecoverableError(`Mensaje no encontrado: ${messageId}`);
  }

  const { tenantId } = message;

  if (message.deliveryStatus === 'sent') {
    return;
  }

  if (message.direction !== 'out' || message.sender !== 'human') {
    await markFailed(messageId, tenantId, 'El mensaje no es un saliente humano');
    throw new UnrecoverableError('El mensaje no es un saliente humano');
  }

  const channelType = message.conversation.channel.type as ChannelType;
  if (channelType !== 'whatsapp' && channelType !== 'email') {
    await markFailed(messageId, tenantId, `Canal no soportado para cola: ${channelType}`);
    throw new UnrecoverableError(`Canal no soportado para cola: ${channelType}`);
  }

  const externalIdRaw = message.conversation.contact.externalId;
  const maxAttempts = job.opts.attempts ?? 5;
  const isLastAttempt = job.attemptsMade + 1 >= maxAttempts;

  const failUnrecoverable = async (reason: string): Promise<never> => {
    await markFailed(messageId, tenantId, reason);
    throw new UnrecoverableError(reason);
  };

  try {
    // Canal inexistente: no tiene sentido reintentar. Existente pero desconectado: sí.
    const channelExists = await (deps.hasChannel ?? defaultHasChannel)(tenantId, channelType);
    if (!channelExists) {
      await failUnrecoverable('El canal no está configurado');
      return;
    }

    if (channelType === 'whatsapp') {
      // No se normaliza el número: el adapter ya arma el chatId con los dígitos
      // (chatIdFor) y reescribirlo rompería ids de otros países o internos.
      if (!externalIdRaw || !/\d/.test(externalIdRaw)) {
        await failUnrecoverable('Número de WhatsApp del contacto inválido');
        return;
      }
      const send =
        deps.sendWhatsApp ??
        ((_tenantId: string, to: string, body: string, channelId: string) =>
          whatsAppAdapter.sendFromChannel(channelId, to, body));
      await send(tenantId, externalIdRaw, message.content, message.conversation.channel.id);
    } else {
      if (!externalIdRaw?.trim()) {
        await failUnrecoverable('Email del contacto inválido');
        return;
      }
      const send = deps.sendEmail ?? sendTenantEmail;
      const subject = message.deliverySubject ?? undefined;
      await send(tenantId, externalIdRaw, message.content, subject);
    }

    await prisma.message.updateMany({
      where: { id: messageId, tenantId },
      data: {
        deliveryStatus: 'sent',
        deliveryError: null,
      },
    });
  } catch (error) {
    if (error instanceof UnrecoverableError) {
      throw error;
    }

    const readable = truncateDeliveryError(
      error instanceof Error ? error.message : 'No se pudo enviar el mensaje',
    );

    if (isLastAttempt) {
      await markFailed(messageId, tenantId, readable);
    }

    throw error instanceof Error ? error : new Error(readable);
  }
}
