import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { handleIncomingMessage } from '../channels/message-router';
import { readStoredWebChatConfig } from '../channels/webchat/WebChatAdapter';
import { prisma } from '../db/prisma';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const VISITOR_TOKEN_PATTERN = '^[A-Za-z0-9_-]{16,128}$';
const MESSAGES_LIMIT = 50;
const VISITOR_NAME = 'Visitante web';

const tenantParamsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['tenantId'],
  properties: {
    tenantId: { type: 'string', pattern: UUID_PATTERN },
  },
};

interface TenantParams {
  tenantId: string;
}

interface StartBody {
  visitorToken?: string;
}

interface PostMessageBody {
  visitorToken: string;
  content: string;
}

interface ListQuery {
  visitorToken: string;
  after?: string;
}

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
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

function isQueueUnavailable(error: unknown): boolean {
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

function newVisitorToken(): string {
  return randomBytes(24).toString('base64url');
}

async function connectedWebChat(tenantId: string) {
  return prisma.channel.findFirst({
    where: { tenantId, type: 'webchat', status: 'connected' },
    orderBy: { id: 'asc' },
  });
}

export async function registerWidgetRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '';
    if (!path.startsWith('/widget/')) {
      return;
    }
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    reply.header('Access-Control-Allow-Headers', 'Content-Type');
    reply.header('Access-Control-Max-Age', '600');
    if (request.method === 'OPTIONS') {
      return reply.code(204).send();
    }
  });

  app.post<{ Params: TenantParams; Body: StartBody }>(
    '/widget/:tenantId/start',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        params: tenantParamsSchema,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            visitorToken: { type: 'string', pattern: VISITOR_TOKEN_PATTERN },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.params.tenantId;
      try {
        const channel = await connectedWebChat(tenantId);
        if (!channel) {
          return reply.code(404).send({ error: 'channel_not_connected' });
        }
        const config = readStoredWebChatConfig(channel.config);
        const provided = request.body?.visitorToken;
        const existingContact = provided
          ? await prisma.contact.findFirst({
              where: { tenantId, channelId: channel.id, externalId: provided },
            })
          : null;

        if (existingContact) {
          const open = await prisma.conversation.findFirst({
            where: {
              tenantId,
              channelId: channel.id,
              contactId: existingContact.id,
              status: { not: 'closed' },
            },
            orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
            select: { id: true },
          });
          if (open) {
            return {
              visitorToken: existingContact.externalId,
              conversationId: open.id,
              greeting: config.greeting,
              accentColor: config.accentColor,
            };
          }
        }

        const created = await prisma.$transaction(async (tx) => {
          const contact = existingContact
            ? existingContact
            : await tx.contact.create({
                data: {
                  tenantId,
                  channelId: channel.id,
                  externalId: newVisitorToken(),
                  name: VISITOR_NAME,
                },
              });
          const defaultProfile = await tx.agentProfile.findFirst({
            where: { tenantId, isDefault: true },
            select: { id: true },
          });
          const conversation = await tx.conversation.create({
            data: {
              tenantId,
              channelId: channel.id,
              contactId: contact.id,
              status: 'bot',
              agentProfileId: defaultProfile?.id ?? null,
              lastMessageAt: new Date(),
            },
            select: { id: true },
          });
          return { contact, conversation };
        });

        return {
          visitorToken: created.contact.externalId,
          conversationId: created.conversation.id,
          greeting: config.greeting,
          accentColor: config.accentColor,
        };
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Params: TenantParams; Body: PostMessageBody }>(
    '/widget/:tenantId/messages',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        params: tenantParamsSchema,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['visitorToken', 'content'],
          properties: {
            visitorToken: { type: 'string', pattern: VISITOR_TOKEN_PATTERN },
            content: { type: 'string', minLength: 1, maxLength: 10000 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.params.tenantId;
      const content = request.body.content.trim();
      if (!content) {
        return reply.code(400).send({ error: 'invalid_content', message: 'El mensaje no puede estar vacío' });
      }

      try {
        const channel = await connectedWebChat(tenantId);
        if (!channel) {
          return reply.code(404).send({ error: 'channel_not_connected' });
        }
        const contact = await prisma.contact.findFirst({
          where: {
            tenantId,
            channelId: channel.id,
            externalId: request.body.visitorToken,
          },
          select: { externalId: true },
        });
        if (!contact) {
          return reply.code(404).send({ error: 'visitor_not_found' });
        }

        if (!contact.externalId) {
          return reply.code(404).send({ error: 'visitor_not_found' });
        }

        await handleIncomingMessage({
          tenantId,
          channelId: channel.id,
          externalContactId: contact.externalId,
          content,
          externalMessageId: randomUUID(),
          receivedAt: new Date(),
        });
        return reply.code(201).send({ ok: true });
      } catch (error) {
        if (isQueueUnavailable(error)) {
          return reply.code(503).send({ error: 'queue_unavailable' });
        }
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.get<{ Params: TenantParams; Querystring: ListQuery }>(
    '/widget/:tenantId/messages',
    {
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
      schema: {
        params: tenantParamsSchema,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['visitorToken'],
          properties: {
            visitorToken: { type: 'string', pattern: VISITOR_TOKEN_PATTERN },
            after: { type: 'string', minLength: 1, maxLength: 40 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.params.tenantId;
      let after: Date | null = null;
      if (request.query.after) {
        after = new Date(request.query.after);
        if (Number.isNaN(after.getTime())) {
          return reply.code(400).send({ error: 'invalid_after' });
        }
      }

      try {
        const channel = await connectedWebChat(tenantId);
        if (!channel) {
          return reply.code(404).send({ error: 'channel_not_connected' });
        }
        const contact = await prisma.contact.findFirst({
          where: {
            tenantId,
            channelId: channel.id,
            externalId: request.query.visitorToken,
          },
          select: { id: true },
        });
        if (!contact) {
          return reply.code(404).send({ error: 'visitor_not_found' });
        }

        const open = await prisma.conversation.findFirst({
          where: {
            tenantId,
            channelId: channel.id,
            contactId: contact.id,
            status: { not: 'closed' },
          },
          orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
          select: { id: true },
        });
        const conversation =
          open ??
          (await prisma.conversation.findFirst({
            where: { tenantId, channelId: channel.id, contactId: contact.id },
            orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
            select: { id: true },
          }));
        if (!conversation) {
          return { messages: [] };
        }

        const rows = after
          ? await prisma.message.findMany({
              where: {
                tenantId,
                conversationId: conversation.id,
                createdAt: { gt: after },
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              take: MESSAGES_LIMIT,
              select: {
                id: true,
                direction: true,
                sender: true,
                content: true,
                createdAt: true,
              },
            })
          : (
              await prisma.message.findMany({
                where: { tenantId, conversationId: conversation.id },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                take: MESSAGES_LIMIT,
                select: {
                  id: true,
                  direction: true,
                  sender: true,
                  content: true,
                  createdAt: true,
                },
              })
            ).reverse();

        return {
          messages: rows.map((row) => ({
            id: row.id,
            direction: row.direction,
            sender: row.sender,
            content: row.content,
            createdAt: row.createdAt,
          })),
        };
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );
}
