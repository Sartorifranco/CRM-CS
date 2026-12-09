import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { requireTenantAdmin } from '../lib/tenant-admin';
import { recordAudit } from '../lib/audit-log';
import { requireProduct } from '../platform/products';
import {
  WebChatConfigError,
  readStoredWebChatConfig,
  webChatAdapter,
} from '../channels/webchat/WebChatAdapter';

interface ConnectBody {
  greeting: string;
  accentColor: string;
}

const ACCENT_PATTERN = '^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$';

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

export async function registerWebChatRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.post<{ Body: ConnectBody }>(
    '/channels/webchat/connect',
    {
      preHandler: requireTenantAdmin,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['greeting', 'accentColor'],
          properties: {
            greeting: { type: 'string', maxLength: 500 },
            accentColor: { type: 'string', pattern: ACCENT_PATTERN },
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
        await webChatAdapter.connect(tenantId, request.body);
        const channel = await prisma.channel.findFirst({
          where: { tenantId, type: 'webchat' },
          orderBy: { id: 'asc' },
        });
        if (!channel) {
          return reply.code(503).send({ error: 'database_unavailable' });
        }
        const config = readStoredWebChatConfig(channel.config);
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'channel.connected',
          entityType: 'channel',
          entityId: channel.id,
          metadata: { type: 'webchat' },
        });
        return reply.code(200).send({
          channelId: channel.id,
          status: await webChatAdapter.getStatus(tenantId),
          greeting: config.greeting,
          accentColor: config.accentColor,
        });
      } catch (error) {
        if (error instanceof WebChatConfigError) {
          return reply.code(400).send({ error: 'invalid_webchat_config', message: error.message });
        }
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post('/channels/webchat/disconnect', { preHandler: requireTenantAdmin }, async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    try {
      const channel = await prisma.channel.findFirst({
        where: { tenantId, type: 'webchat' },
        orderBy: { id: 'asc' },
      });
      if (!channel) {
        return reply.code(404).send({ error: 'channel_not_found' });
      }

      await webChatAdapter.disconnect(tenantId);
      await recordAudit({
        tenantId,
        actorUserId: request.user.userId,
        action: 'channel.disconnected',
        entityType: 'channel',
        entityId: channel.id,
        metadata: { type: 'webchat' },
      });
      return reply.code(200).send({
        channelId: channel.id,
        status: await webChatAdapter.getStatus(tenantId),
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
