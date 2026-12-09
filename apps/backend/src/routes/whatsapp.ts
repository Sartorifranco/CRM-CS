import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { requireTenantAdmin } from '../lib/tenant-admin';
import { recordAudit } from '../lib/audit-log';
import { whatsAppAdapter } from '../channels/whatsapp/WhatsAppAdapter';
import { enqueueWhatsAppConnect, enqueueWhatsAppDisconnect, isQueueUnavailable } from '../queues/whatsapp';
import { requireProduct } from '../platform/products';


const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

interface ConnectBody {
  channelId?: string;
  config?: Record<string, unknown>;
}

interface QrParams {
  channelId: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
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
    if (error.code === 'P1001' || error.code === 'P1017' || error.code === 'P2021') {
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

export async function registerWhatsAppRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.post<{ Body: ConnectBody }>(
    '/channels/whatsapp/connect',
    {
      preHandler: requireTenantAdmin,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            channelId: { type: 'string', pattern: UUID_PATTERN },
            config: { type: 'object' },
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
        const requestedId = request.body?.channelId;
        const existing = requestedId
          ? await prisma.channel.findFirst({
              where: { id: requestedId, tenantId, type: 'whatsapp' },
            })
          : await prisma.channel.findFirst({
              where: { tenantId, type: 'whatsapp' },
              orderBy: { id: 'asc' },
            });

        if (requestedId && !existing) {
          return reply.code(404).send({ error: 'channel_not_found' });
        }

        const config = {
          ...(existing ? asRecord(existing.config) : {}),
          ...asRecord(request.body?.config),
          sessionPath: `whatsapp-sessions/${tenantId}`,
        };

        const channel = existing
          ? await prisma.channel.update({
              where: { id: existing.id },
              data: {
                status: 'disconnected',
                config: config as Prisma.InputJsonValue,
              },
            })
          : await prisma.channel.create({
              data: {
                tenantId,
                type: 'whatsapp',
                status: 'disconnected',
                config: config as Prisma.InputJsonValue,
              },
            });

        await enqueueWhatsAppConnect({
          tenantId,
          channelId: channel.id,
          config: asRecord(channel.config),
        });

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'channel.connected',
          entityType: 'channel',
          entityId: channel.id,
          metadata: { type: 'whatsapp' },
        });

        return reply.code(202).send({
          channelId: channel.id,
          status: channel.status,
        });
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post(
    '/channels/whatsapp/disconnect',
    { preHandler: requireTenantAdmin },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const channel = await prisma.channel.findFirst({
          where: { tenantId, type: 'whatsapp' },
          orderBy: { id: 'asc' },
        });
        if (!channel) {
          return reply.code(404).send({ error: 'channel_not_found' });
        }

        await enqueueWhatsAppDisconnect({
          tenantId,
          channelId: channel.id,
        });

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'channel.disconnected',
          entityType: 'channel',
          entityId: channel.id,
          metadata: { type: 'whatsapp' },
        });

        return reply.code(202).send({
          channelId: channel.id,
          status: 'disconnected',
        });
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.get<{ Params: QrParams }>(
    '/channels/whatsapp/:channelId/qr',
    {
      schema: {
        params: {
          type: 'object',
          required: ['channelId'],
          properties: {
            channelId: { type: 'string', pattern: UUID_PATTERN },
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
        const channel = await prisma.channel.findFirst({
          where: {
            id: request.params.channelId,
            tenantId,
            type: 'whatsapp',
          },
        });
        if (!channel) {
          return reply.code(404).send({ error: 'channel_not_found' });
        }

        // El frontend consulta esto cada pocos segundos mientras conecta: devolvemos siempre el
        // estado, y el QR cuando hay uno. WhatsApp lo renueva cada ~20 s, por eso se consulta
        // de nuevo aunque ya se haya mostrado uno.
        const qr =
          channel.status === 'pending_qr' ? await whatsAppAdapter.getQrDataUrl(tenantId) : null;
        return { status: channel.status, qr };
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
