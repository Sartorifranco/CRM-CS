import type { ConversationStatus } from '@prisma/client';
import { prisma } from '../db/prisma';
import { resolveChannelContact } from '../lib/contact-identity';
import { hasProductAccess } from '../platform/products';
import { enqueueAiReply } from '../queues/ai-reply';
import type { IncomingMessage, OwnMessage } from './types';
import { emailAdapter } from './email/EmailAdapter';
import { whatsAppAdapter } from './whatsapp/WhatsAppAdapter';

interface StoredIncoming {
  conversationId: string;
  messageId: string;
  status: ConversationStatus;
}

let registered = false;

function receivedAtOf(value: Date): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }
  return new Date();
}

/**
 * Persiste el mensaje entrante y, si la conversación está en `bot`, encola `ai-reply`.
 * Hay que registrarlo en el proceso donde vive el adapter: los handlers no cruzan procesos.
 */
export function registerMessageRouter(): void {
  if (registered) {
    return;
  }
  registered = true;
  whatsAppAdapter.onMessageReceived(handleIncomingMessage);
  whatsAppAdapter.onOwnMessage(handleOwnMessage);
  emailAdapter.onMessageReceived(handleIncomingMessage);
}

export async function handleIncomingMessage(message: IncomingMessage): Promise<void> {
  if (!message.tenantId || !message.channelId || !message.externalContactId) {
    throw new Error('Mensaje entrante incompleto');
  }

  const receivedAt = receivedAtOf(message.receivedAt);
  const content = typeof message.content === 'string' ? message.content : '';
  const stored = await prisma.$transaction(async (tx): Promise<StoredIncoming | null> => {
    if (message.externalMessageId) {
      const duplicate = await tx.message.findFirst({
        where: { tenantId: message.tenantId, externalId: message.externalMessageId },
        select: { id: true },
      });
      if (duplicate) {
        return null;
      }
    }

    const channel = await tx.channel.findFirst({
      where: { id: message.channelId, tenantId: message.tenantId },
      select: { id: true, type: true },
    });
    if (!channel) {
      throw new Error('Canal no encontrado para el mensaje entrante');
    }

    const contact = await resolveChannelContact(tx, {
      tenantId: message.tenantId,
      channelId: message.channelId,
      channelType: channel.type,
      externalId: message.externalContactId,
      name: message.contactName?.trim().slice(0, 200) || message.externalContactId,
    });

    const existing = await tx.conversation.findFirst({
      where: {
        tenantId: message.tenantId,
        channelId: message.channelId,
        contactId: contact.id,
        status: { not: 'closed' },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
    });

    const defaultProfile = existing
      ? null
      : await tx.agentProfile.findFirst({
          where: { tenantId: message.tenantId, isDefault: true },
          select: { id: true },
        });

    const conversation = existing
      ? await tx.conversation.update({
          where: { id: existing.id },
          data: { lastMessageAt: receivedAt },
        })
      : await tx.conversation.create({
          data: {
            tenantId: message.tenantId,
            channelId: message.channelId,
            contactId: contact.id,
            status: 'bot',
            agentProfileId: defaultProfile?.id ?? null,
            lastMessageAt: receivedAt,
          },
        });

    const saved = await tx.message.create({
      data: {
        conversationId: conversation.id,
        tenantId: message.tenantId,
        direction: 'in',
        sender: 'contact',
        content,
        contentType: message.contentType ?? 'text',
        externalId: message.externalMessageId || null,
        createdAt: receivedAt,
      },
      select: { id: true },
    });

    return {
      conversationId: conversation.id,
      messageId: saved.id,
      status: conversation.status,
    };
  });

  if (!stored || stored.status !== 'bot') {
    return;
  }

  // Los mensajes se guardan aunque el CRM esté inactivo; la IA no responde.
  if (!(await hasProductAccess(message.tenantId, 'crm'))) {
    return;
  }

  await enqueueAiReply({
    conversationId: stored.conversationId,
    messageId: stored.messageId,
  });
}

/**
 * El dueño contestó desde su teléfono: se guarda en la conversación abierta y la IA deja de
 * responder, para no hablar encima de una persona. Si no hay conversación abierta no se guarda
 * nada: puede ser un chat personal.
 */
export async function handleOwnMessage(message: OwnMessage): Promise<void> {
  const sentAt = receivedAtOf(message.receivedAt);
  await prisma.$transaction(async (tx) => {
    const duplicate = await tx.message.findFirst({
      where: { tenantId: message.tenantId, externalId: message.externalMessageId },
      select: { id: true },
    });
    if (duplicate) {
      return;
    }
    const conversation = await tx.conversation.findFirst({
      where: {
        tenantId: message.tenantId,
        channelId: message.channelId,
        contact: { externalId: message.externalContactId },
        status: { not: 'closed' },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    if (!conversation) {
      return;
    }
    await tx.message.create({
      data: {
        conversationId: conversation.id,
        tenantId: message.tenantId,
        direction: 'out',
        sender: 'human',
        content: message.content,
        contentType: message.contentType ?? 'text',
        externalId: message.externalMessageId,
        createdAt: sentAt,
      },
    });
    await tx.conversation.update({
      where: { id: conversation.id },
      data: { status: 'human', lastMessageAt: sentAt },
    });
    await tx.pendingAiReply.deleteMany({ where: { conversationId: conversation.id } });
  });
}
