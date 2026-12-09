import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { requireTenantAdmin } from '../lib/tenant-admin';
import { recordAudit } from '../lib/audit-log';
import { TelegramChannelError, telegramAdapter } from '../channels/telegram/TelegramAdapter';
import { TELEGRAM_BOT_TOKEN_PATTERN } from '../channels/telegram/telegram-api';
import { isQueueUnavailable } from '../queues/telegram';
import { requireProduct } from '../platform/products';


interface ConnectBody {
  botToken: string;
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
  if (isQueueUnavailable(error)) {
    void reply.code(503).send({ error: 'queue_unavailable' });
    return true;
  }
  return false;
}

export async function registerTelegramRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.post<{ Body: ConnectBody }>(
    '/channels/telegram/connect',
    {
      preHandler: requireTenantAdmin,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['botToken'],
          properties: {
            botToken: {
              type: 'string',
              minLength: 27,
              maxLength: 100,
              pattern: TELEGRAM_BOT_TOKEN_PATTERN,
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

      try {
        await telegramAdapter.connect(tenantId, { botToken: request.body.botToken });
        const channel = await prisma.channel.findFirst({
          where: { tenantId, type: 'telegram' },
          orderBy: { id: 'asc' },
        });
        if (!channel) {
          return reply.code(503).send({ error: 'database_unavailable' });
        }
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'channel.connected',
          entityType: 'channel',
          entityId: channel.id,
          metadata: { type: 'telegram' },
        });
        return reply.code(200).send({
          channelId: channel.id,
          status: await telegramAdapter.getStatus(tenantId),
        });
      } catch (error) {
        if (error instanceof TelegramChannelError) {
          return reply.code(400).send({ error: error.code, message: error.message });
        }
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post('/channels/telegram/disconnect', { preHandler: requireTenantAdmin }, async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    try {
      const channel = await prisma.channel.findFirst({
        where: { tenantId, type: 'telegram' },
        orderBy: { id: 'asc' },
      });
      if (!channel) {
        return reply.code(404).send({ error: 'channel_not_found' });
      }

      await telegramAdapter.disconnect(tenantId);
      await recordAudit({
        tenantId,
        actorUserId: request.user.userId,
        action: 'channel.disconnected',
        entityType: 'channel',
        entityId: channel.id,
        metadata: { type: 'telegram' },
      });
      return reply.code(200).send({
        channelId: channel.id,
        status: await telegramAdapter.getStatus(tenantId),
      });
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });
  });
}
