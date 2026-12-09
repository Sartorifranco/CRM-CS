import {
  Prisma,
  type AgentRole,
  type ChannelType,
  type MessageDeliveryStatus,
  type MessageDirection,
  type MessageSender,
} from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { telegramAdapter } from '../channels/telegram/TelegramAdapter';
import { mercadoLibreAdapter } from '../channels/mercadolibre/MercadoLibreAdapter';
import { webChatAdapter } from '../channels/webchat/WebChatAdapter';
import { normalizeWhatsAppNumber } from '../channels/whatsapp/phone';
import { resolveChannelContact } from '../lib/contact-identity';
import { requireProduct } from '../platform/products';
import {
  enqueueOutboundMessage,
  type OutboundChannel,
} from '../queues/outbound-message';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const PREVIEW_LENGTH = 140;
const CONVERSATIONS_LIST_LIMIT = 200;
const MESSAGES_LIST_LIMIT = 200;

const CONVERSATION_STATUSES = ['needs_human', 'bot', 'human', 'closed'] as const;

type ConversationStatusFilter = (typeof CONVERSATION_STATUSES)[number];

interface ListQuery {
  status?: ConversationStatusFilter;
  assignedToMe?: boolean;
}

interface ConversationParams {
  id: string;
}

interface MessageBody {
  content: string;
}

interface OutboundConversationBody {
  channel: 'whatsapp' | 'email';
  /** Número o cuenta desde donde escribir, si hay varios del mismo tipo. */
  channelId?: string;
  to: string;
  name?: string;
  subject?: string;
  content: string;
}

const OUTBOUND_CHANNELS = ['whatsapp', 'email'] as const;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface AgentProfileBody {
  agentProfileId: string;
}

interface AssignBody {
  userId: string;
}

interface ConversationTagsBody {
  tagIds: string[];
}

const conversationSelect = {
  id: true,
  status: true,
  assignedUserId: true,
  lastMessageAt: true,
  escalationReason: true,
  escalatedAt: true,
  channel: { select: { type: true, name: true } },
  contact: { select: { id: true, name: true, externalId: true } },
  agentProfile: { select: { id: true, name: true, role: true } },
  tags: {
    orderBy: [{ name: 'asc' as const }, { id: 'asc' as const }],
    select: { id: true, name: true, color: true },
  },
  messages: {
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    take: 1,
    select: { content: true, contentType: true, direction: true },
  },
  pendingAiReply: { select: { id: true, content: true, createdAt: true } },
} satisfies Prisma.ConversationSelect;

type ConversationRow = Prisma.ConversationGetPayload<{ select: typeof conversationSelect }>;

interface ConversationItem {
  id: string;
  status: ConversationRow['status'];
  channelType: ChannelType;
  /** Nombre del número o cuenta ("Ventas"); vacío si no tiene. */
  channelName: string;
  contact: {
    id: string;
    name: string;
    externalId: string | null;
  };
  assignedUserId: string | null;
  lastMessageAt: Date | null;
  escalationReason: string | null;
  escalatedAt: Date | null;
  lastMessagePreview: string | null;
  lastMessageType: string | null;
  lastMessageDirection: MessageDirection | null;
  agentProfile: {
    id: string;
    name: string;
    role: AgentRole;
  } | null;
  tags: Array<{
    id: string;
    name: string;
    color: string;
  }>;
  pendingAiReply: {
    id: string;
    content: string;
    createdAt: Date;
  } | null;
}

interface MessageItem {
  id: string;
  direction: MessageDirection;
  sender: MessageSender;
  content: string;
  contentType: string;
  createdAt: Date;
  deliveryStatus: MessageDeliveryStatus | null;
  deliveryError: string | null;
}

const messageSelect = {
  id: true,
  direction: true,
  sender: true,
  content: true,
  contentType: true,
  createdAt: true,
  deliveryStatus: true,
  deliveryError: true,
} satisfies Prisma.MessageSelect;

const idParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

function previewContent(content: string | undefined): string | null {
  if (!content) {
    return null;
  }
  return content.slice(0, PREVIEW_LENGTH);
}

function toConversationItem(row: ConversationRow): ConversationItem {
  return {
    id: row.id,
    status: row.status,
    channelType: row.channel.type,
    channelName: row.channel.name,
    contact: {
      id: row.contact.id,
      name: row.contact.name,
      externalId: row.contact.externalId,
    },
    assignedUserId: row.assignedUserId,
    lastMessageAt: row.lastMessageAt,
    escalationReason: row.escalationReason,
    escalatedAt: row.escalatedAt,
    lastMessagePreview: previewContent(row.messages[0]?.content),
    lastMessageType: row.messages[0]?.contentType ?? null,
    lastMessageDirection: row.messages[0]?.direction ?? null,
    agentProfile: row.agentProfile,
    tags: row.tags,
    pendingAiReply: row.pendingAiReply,
  };
}

function toMessageItem(message: MessageItem): MessageItem {
  return {
    id: message.id,
    direction: message.direction,
    sender: message.sender,
    content: message.content,
    contentType: message.contentType,
    createdAt: message.createdAt,
    deliveryStatus: message.deliveryStatus,
    deliveryError: message.deliveryError,
  };
}

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2003') {
      void reply.code(404).send({ error: 'tenant_not_found' });
      return true;
    }
    if (error.code === 'P2023') {
      void reply.code(400).send({ error: 'invalid_id' });
      return true;
    }
    if (
      error.code === 'P1000' ||
      error.code === 'P1001' ||
      error.code === 'P1003' ||
      error.code === 'P1017' ||
      error.code === 'P2021'
    ) {
      void reply.code(503).send({ error: 'database_unavailable' });
      return true;
    }
  }
  return false;
}

function channelLabel(channelType: ChannelType): string {
  if (channelType === 'whatsapp') {
    return 'WhatsApp';
  }
  if (channelType === 'webchat') {
    return 'Chat web';
  }
  if (channelType === 'telegram') {
    return 'Telegram';
  }
  if (channelType === 'mercadolibre') {
    return 'Mercado Libre';
  }
  return 'Email';
}

function isQueuedOutboundChannel(channelType: ChannelType): channelType is OutboundChannel {
  return channelType === 'whatsapp' || channelType === 'email';
}

/** Envío directo solo para canales cuya sesión vive en el proceso del API. */
async function sendDirectToChannel(
  channelType: 'webchat' | 'telegram' | 'mercadolibre',
  tenantId: string,
  externalId: string,
  content: string,
  channelId: string,
): Promise<void> {
  if (channelType === 'webchat') {
    await webChatAdapter.sendMessage(tenantId, externalId, content);
    return;
  }
  if (channelType === 'mercadolibre') {
    await mercadoLibreAdapter.sendFromChannel(tenantId, channelId, externalId, content);
    return;
  }
  await telegramAdapter.sendMessage(tenantId, externalId, content);
}

async function enqueueOrMarkFailed(
  channel: OutboundChannel,
  messageId: string,
  tenantId: string,
  options: { retry?: boolean } = {},
): Promise<{ queued: boolean }> {
  try {
    await enqueueOutboundMessage(channel, messageId, options);
    return { queued: true };
  } catch (error) {
    await prisma.message.updateMany({
      where: { id: messageId, tenantId },
      data: {
        deliveryStatus: 'failed',
        deliveryError: 'No se pudo encolar el envío',
      },
    });
    return { queued: false };
  }
}

function normalizeEmailAddress(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email) || email.length > 320) {
    return null;
  }
  return email;
}

async function loadConversation(
  tenantId: string,
  conversationId: string,
): Promise<ConversationItem | null> {
  const row = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    select: conversationSelect,
  });
  if (!row) {
    return null;
  }
  return toConversationItem(row);
}

export async function registerConversationRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.get<{ Querystring: ListQuery }>(
    '/conversations',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: [...CONVERSATION_STATUSES] },
            assignedToMe: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        // Tope defensivo: sin esto, un tenant con mucho historial haría que
        // esta consulta (y la respuesta) crezcan sin límite. Las más recientes
        // son las que importan para la bandeja; paginación real queda
        // pendiente si algún tenant realmente necesita ver más de esto.
        const rows = await prisma.conversation.findMany({
          where: {
            tenantId,
            ...(request.query.status ? { status: request.query.status } : {}),
            ...(request.query.assignedToMe ? { assignedUserId: request.user.userId } : {}),
          },
          orderBy: [
            { lastMessageAt: { sort: 'desc', nulls: 'last' } },
            { id: 'desc' },
          ],
          take: CONVERSATIONS_LIST_LIMIT,
          select: conversationSelect,
        });
        return rows.map(toConversationItem);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Body: OutboundConversationBody }>(
    '/conversations',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['channel', 'to', 'content'],
          properties: {
            channel: { type: 'string', enum: [...OUTBOUND_CHANNELS] },
            channelId: { type: 'string', format: 'uuid' },
            to: { type: 'string', minLength: 1, maxLength: 320 },
            name: { type: 'string', minLength: 1, maxLength: 200 },
            subject: { type: 'string', minLength: 1, maxLength: 200 },
            content: { type: 'string', minLength: 1, maxLength: 10000 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const content = request.body.content.trim();
      if (!content) {
        return reply.code(400).send({
          error: 'invalid_content',
          message: 'El mensaje no puede estar vacío',
        });
      }

      const channelType = request.body.channel;
      let externalId: string;
      if (channelType === 'whatsapp') {
        const normalized = normalizeWhatsAppNumber(request.body.to);
        if (!normalized) {
          return reply.code(400).send({
            error: 'invalid_recipient',
            message: 'El número de WhatsApp no es válido. Usá solo dígitos, con o sin + y espacios.',
          });
        }
        externalId = normalized;
      } else {
        const normalized = normalizeEmailAddress(request.body.to);
        if (!normalized) {
          return reply.code(400).send({
            error: 'invalid_recipient',
            message: 'El email del destinatario no es válido.',
          });
        }
        externalId = normalized;
      }

      const displayName = request.body.name?.trim() || externalId;
      const subject = request.body.subject?.trim() || undefined;

      try {
        const requestedChannelId = request.body.channelId;
        const channel = await prisma.channel.findFirst({
          where: {
            tenantId,
            type: channelType,
            ...(requestedChannelId ? { id: requestedChannelId } : { status: 'connected' }),
          },
          orderBy: { id: 'asc' },
          select: { id: true, status: true, type: true },
        });
        if (!channel || channel.status !== 'connected') {
          return reply.code(409).send({
            error: 'channel_not_connected',
            message: `El canal de ${channelLabel(channelType)} no está conectado. Conectalo en Configuración → Canales.`,
          });
        }

        const saved = await prisma.$transaction(async (tx) => {
          const contact = await resolveChannelContact(tx, {
            tenantId,
            channelId: channel.id,
            channelType: channel.type,
            externalId,
            name: displayName,
            overwriteName: Boolean(request.body.name?.trim()),
          });

          const existing = await tx.conversation.findFirst({
            where: {
              tenantId,
              channelId: channel.id,
              contactId: contact.id,
              status: { not: 'closed' },
            },
            orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
            select: { id: true, assignedUserId: true },
          });

          const openConversation = existing
            ? await tx.conversation.update({
                where: { id: existing.id },
                data: {
                  status: 'human',
                  assignedUserId: existing.assignedUserId ?? request.user.userId,
                },
                select: { id: true, assignedUserId: true },
              })
            : await tx.conversation.create({
                data: {
                  tenantId,
                  channelId: channel.id,
                  contactId: contact.id,
                  status: 'human',
                  assignedUserId: request.user.userId,
                },
                select: { id: true, assignedUserId: true },
              });

          const message = await tx.message.create({
            data: {
              conversationId: openConversation.id,
              tenantId,
              direction: 'out',
              sender: 'human',
              content,
              contentType: 'text',
              deliveryStatus: 'pending',
              ...(subject ? { deliverySubject: subject } : {}),
            },
            select: messageSelect,
          });

          await tx.conversation.update({
            where: { id: openConversation.id },
            data: { lastMessageAt: message.createdAt },
          });

          return {
            conversationId: openConversation.id,
            messageId: message.id,
            reused: Boolean(existing),
            newlyAssigned: !existing?.assignedUserId,
          };
        });

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: saved.reused ? 'conversation.outbound_message' : 'conversation.outbound_created',
          entityType: 'conversation',
          entityId: saved.conversationId,
          metadata: {
            channel: channelType,
            to: externalId,
            ...(subject ? { subject } : {}),
          },
        });

        if (saved.newlyAssigned) {
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'conversation.assigned',
            entityType: 'conversation',
            entityId: saved.conversationId,
            metadata: { userId: request.user.userId },
          });
        }

        const enqueueResult = await enqueueOrMarkFailed(
          channelType,
          saved.messageId,
          tenantId,
        );
        if (!enqueueResult.queued) {
          request.log.error(
            { conversationId: saved.conversationId, messageId: saved.messageId },
            'No se pudo encolar el mensaje saliente',
          );
        }

        const conversation = await loadConversation(tenantId, saved.conversationId);
        if (!conversation) {
          return reply.code(500).send({ error: 'conversation_load_failed' });
        }
        return reply.code(saved.reused ? 200 : 201).send(conversation);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.get<{ Params: ConversationParams }>(
    '/conversations/:id',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const conversation = await loadConversation(tenantId, request.params.id);
        if (!conversation) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }
        return conversation;
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.get<{ Params: ConversationParams }>(
    '/conversations/:id/messages',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const conversation = await prisma.conversation.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!conversation) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }

        // Traemos los últimos N en orden descendente y los damos vuelta,
        // igual que loadDefaultContext en AIEngineService: así el tope cae
        // sobre los mensajes más viejos, no sobre los más recientes.
        const messages = await prisma.message.findMany({
          where: { conversationId: conversation.id, tenantId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: MESSAGES_LIST_LIMIT,
          select: messageSelect,
        });
        return messages.reverse().map(toMessageItem);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Params: ConversationParams; Body: MessageBody }>(
    '/conversations/:id/messages',
    {
      schema: {
        params: idParamsSchema,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['content'],
          properties: {
            content: { type: 'string', minLength: 1, maxLength: 10000 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const content = request.body.content.trim();
      if (!content) {
        return reply.code(400).send({ error: 'invalid_content', message: 'El mensaje no puede estar vacío' });
      }

      try {
        const saved = await prisma.$transaction(async (tx) => {
          const conversation = await tx.conversation.findFirst({
            where: { id: request.params.id, tenantId },
            select: {
              id: true,
              assignedUserId: true,
              channel: { select: { id: true, type: true } },
              contact: { select: { externalId: true } },
            },
          });
          if (!conversation) {
            return null;
          }

          const queued = isQueuedOutboundChannel(conversation.channel.type);
          const message = await tx.message.create({
            data: {
              conversationId: conversation.id,
              tenantId,
              direction: 'out',
              sender: 'human',
              content,
              contentType: 'text',
              deliveryStatus: queued ? 'pending' : 'sent',
            },
            select: messageSelect,
          });
          const assignedUserId = conversation.assignedUserId ? null : request.user.userId;
          await tx.conversation.update({
            where: { id: conversation.id },
            data: {
              status: 'human',
              lastMessageAt: message.createdAt,
              // El primer agente en responder se queda con la conversación;
              // si ya tenía dueño, no lo pisamos.
              ...(assignedUserId ? { assignedUserId } : {}),
            },
          });
          return {
            message,
            channelType: conversation.channel.type,
            channelId: conversation.channel.id,
            externalId: conversation.contact.externalId,
            assignedUserId,
          };
        });

        if (!saved) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }

        if (saved.assignedUserId) {
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'conversation.assigned',
            entityType: 'conversation',
            entityId: request.params.id,
            metadata: { userId: saved.assignedUserId },
          });
        }

        if (isQueuedOutboundChannel(saved.channelType)) {
          const enqueueResult = await enqueueOrMarkFailed(
            saved.channelType,
            saved.message.id,
            tenantId,
          );
          if (!enqueueResult.queued) {
            request.log.error(
              { conversationId: request.params.id, messageId: saved.message.id },
              'No se pudo encolar el mensaje humano',
            );
            const failed = await prisma.message.findFirst({
              where: { id: saved.message.id, tenantId },
              select: messageSelect,
            });
            await prisma.pendingAiReply.deleteMany({
              where: { conversationId: request.params.id, tenantId },
            });
            return reply.code(201).send(toMessageItem(failed ?? { ...saved.message, deliveryStatus: 'failed', deliveryError: 'No se pudo encolar el envío' }));
          }

          await prisma.pendingAiReply.deleteMany({
            where: { conversationId: request.params.id, tenantId },
          });
          return reply.code(201).send(toMessageItem(saved.message));
        }

        // Telegram / chat web: envío directo desde el API.
        if (!saved.externalId) {
          return reply.code(409).send({
            error: 'contact_missing_external_id',
            message: 'El contacto no tiene identificador de canal para enviar el mensaje.',
          });
        }
        try {
          await sendDirectToChannel(
            saved.channelType as 'webchat' | 'telegram' | 'mercadolibre',
            tenantId,
            saved.externalId,
            content,
            saved.channelId,
          );
        } catch (error) {
          request.log.error(
            { err: error, conversationId: request.params.id },
            'El mensaje humano quedó guardado, pero el canal no pudo enviarlo',
          );
          const detail = error instanceof Error && error.message ? error.message : 'error desconocido';
          await prisma.message.updateMany({
            where: { id: saved.message.id, tenantId },
            data: {
              deliveryStatus: 'failed',
              deliveryError: detail.slice(0, 500),
            },
          });
          return reply.code(502).send({
            error: 'channel_send_failed',
            message: `El mensaje quedó guardado, pero no se pudo enviar por ${channelLabel(saved.channelType)}: ${detail}`,
          });
        }

        await prisma.pendingAiReply.deleteMany({
          where: { conversationId: request.params.id, tenantId },
        });

        return reply.code(201).send(toMessageItem(saved.message));
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Params: ConversationParams & { messageId: string } }>(
    '/conversations/:id/messages/:messageId/retry',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id', 'messageId'],
          properties: {
            id: { type: 'string', pattern: UUID_PATTERN },
            messageId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const message = await prisma.message.findFirst({
          where: {
            id: request.params.messageId,
            conversationId: request.params.id,
            tenantId,
            direction: 'out',
            sender: 'human',
            // Sin filtrar por 'failed': si ya está pending/sent, la guarda de abajo responde 409.
            deliveryStatus: { not: null },
          },
          select: {
            id: true,
            conversation: {
              select: { channel: { select: { type: true } } },
            },
          },
        });
        if (!message) {
          return reply.code(404).send({ error: 'message_not_found' });
        }

        const channelType = message.conversation.channel.type;
        if (!isQueuedOutboundChannel(channelType)) {
          return reply.code(404).send({ error: 'message_not_found' });
        }

        // Transición atómica failed → pending: un doble clic (o dos agentes) no encola dos envíos.
        const claimed = await prisma.message.updateMany({
          where: { id: message.id, tenantId, deliveryStatus: 'failed' },
          data: {
            deliveryStatus: 'pending',
            deliveryError: null,
          },
        });
        if (claimed.count === 0) {
          return reply.code(409).send({
            error: 'message_not_failed',
            message: 'El mensaje ya se está reintentando o se envió.',
          });
        }

        const enqueueResult = await enqueueOrMarkFailed(channelType, message.id, tenantId, {
          retry: true,
        });

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'message.retry',
          entityType: 'message',
          entityId: message.id,
          metadata: {
            conversationId: request.params.id,
            channel: channelType,
            queued: enqueueResult.queued,
          },
        });

        const updated = await prisma.message.findFirst({
          where: { id: message.id, tenantId },
          select: messageSelect,
        });
        if (!updated) {
          return reply.code(404).send({ error: 'message_not_found' });
        }
        return toMessageItem(updated);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: ConversationParams }>(
    '/conversations/:id/pending-reply',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const conversation = await prisma.conversation.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!conversation) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }

        const deleted = await prisma.pendingAiReply.deleteMany({
          where: { conversationId: conversation.id, tenantId },
        });
        if (deleted.count === 0) {
          return reply.code(404).send({ error: 'pending_reply_not_found' });
        }
        return { ok: true };
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.put<{ Params: ConversationParams; Body: AgentProfileBody }>(
    '/conversations/:id/agent-profile',
    {
      schema: {
        params: idParamsSchema,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['agentProfileId'],
          properties: {
            agentProfileId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const profile = await prisma.agentProfile.findFirst({
          where: { id: request.body.agentProfileId, tenantId },
          select: { id: true },
        });
        if (!profile) {
          return reply.code(404).send({ error: 'agent_profile_not_found' });
        }

        const existing = await prisma.conversation.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true, agentProfileId: true },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }

        await prisma.conversation.update({
          where: { id: existing.id },
          data: { agentProfileId: profile.id },
        });

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'conversation.agent_profile_changed',
          entityType: 'conversation',
          entityId: existing.id,
          metadata: { from: existing.agentProfileId, to: profile.id },
        });

        const conversation = await loadConversation(tenantId, request.params.id);
        if (!conversation) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }
        return conversation;
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.put<{ Params: ConversationParams; Body: ConversationTagsBody }>(
    '/conversations/:id/tags',
    {
      schema: {
        params: idParamsSchema,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['tagIds'],
          properties: {
            tagIds: {
              type: 'array',
              items: { type: 'string', pattern: UUID_PATTERN },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const tagIds = [...new Set(request.body.tagIds)];

      try {
        const conversation = await prisma.conversation.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!conversation) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }

        if (tagIds.length > 0) {
          const tags = await prisma.tag.findMany({
            where: { tenantId, id: { in: tagIds } },
            select: { id: true },
          });
          if (tags.length !== tagIds.length) {
            return reply.code(404).send({ error: 'tag_not_found' });
          }
        }

        await prisma.conversation.update({
          where: { id: conversation.id },
          data: { tags: { set: tagIds.map((id) => ({ id })) } },
        });

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'conversation.tags_changed',
          entityType: 'conversation',
          entityId: conversation.id,
          metadata: { tagIds },
        });

        const updated = await loadConversation(tenantId, conversation.id);
        if (!updated) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }
        return updated;
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.put<{ Params: ConversationParams; Body: AssignBody }>(
    '/conversations/:id/assignee',
    {
      schema: {
        params: idParamsSchema,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['userId'],
          properties: {
            userId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const user = await prisma.user.findFirst({
          where: { id: request.body.userId, tenantId },
          select: { id: true },
        });
        if (!user) {
          return reply.code(404).send({ error: 'user_not_found' });
        }
        // Asignarla a una persona también saca a la IA de la conversación.
        const updated = await prisma.conversation.updateMany({
          where: { id: request.params.id, tenantId, status: { not: 'closed' } },
          data: { assignedUserId: user.id, status: 'human' },
        });
        if (updated.count === 0) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'conversation.assigned',
          entityType: 'conversation',
          entityId: request.params.id,
          metadata: { userId: user.id },
        });

        const conversation = await loadConversation(tenantId, request.params.id);
        if (!conversation) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }
        return conversation;
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Params: ConversationParams }>(
    '/conversations/:id/release',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const updated = await prisma.conversation.updateMany({
          where: { id: request.params.id, tenantId },
          data: { status: 'bot', assignedUserId: null, escalationReason: null },
          // `escalatedAt` queda: las métricas cuentan que esta conversación pasó por una persona.
        });
        if (updated.count === 0) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'conversation.released',
          entityType: 'conversation',
          entityId: request.params.id,
        });

        const conversation = await loadConversation(tenantId, request.params.id);
        if (!conversation) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }
        return conversation;
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Params: ConversationParams }>(
    '/conversations/:id/close',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const updated = await prisma.conversation.updateMany({
          where: { id: request.params.id, tenantId },
          data: { status: 'closed' },
        });
        if (updated.count === 0) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'conversation.closed',
          entityType: 'conversation',
          entityId: request.params.id,
        });

        const conversation = await loadConversation(tenantId, request.params.id);
        if (!conversation) {
          return reply.code(404).send({ error: 'conversation_not_found' });
        }
        return conversation;
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );
  });
}
