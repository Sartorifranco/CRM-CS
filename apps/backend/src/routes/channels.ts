import { Prisma, type ChannelStatus, type ChannelType } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { readStoredWebChatConfig } from '../channels/webchat/WebChatAdapter';
import { prisma } from '../db/prisma';
import { requireProduct } from '../platform/products';
import { requireTenantAdmin } from '../lib/tenant-admin';


interface ChannelItem {
  id: string;
  type: ChannelType;
  name: string;
  status: ChannelStatus;
  greeting?: string;
  accentColor?: string;
  /** Cuenta conectada (apodo de Mercado Libre). */
  account?: string;
}

const channelSelect = {
  id: true,
  type: true,
  name: true,
  status: true,
  config: true,
} satisfies Prisma.ChannelSelect;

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

function toChannelItem(row: {
  id: string;
  type: ChannelType;
  name: string;
  status: ChannelStatus;
  config: Prisma.JsonValue;
}): ChannelItem {
  const item: ChannelItem = {
    id: row.id,
    type: row.type,
    name: row.name,
    status: row.status,
  };
  if (row.type === 'mercadolibre' && row.config && typeof row.config === 'object' && !Array.isArray(row.config)) {
    const nickname = (row.config as Record<string, unknown>).nickname;
    if (typeof nickname === 'string' && nickname) {
      item.account = nickname;
    }
  }
  if (row.type === 'webchat') {
    const config = readStoredWebChatConfig(row.config);
    item.greeting = config.greeting;
    item.accentColor = config.accentColor;
  }
  return item;
}

export async function registerChannelsRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.get('/channels', async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    try {
      const rows = await prisma.channel.findMany({
        where: { tenantId },
        orderBy: { id: 'asc' },
        select: channelSelect,
      });
      return rows.map(toChannelItem);
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });

  // Nombre visible para el equipo ("Ventas", "Administración"); vacío vuelve al nombre del canal.
  app.patch<{ Params: { id: string }; Body: { name: string } }>(
    '/channels/:id',
    {
      preHandler: requireTenantAdmin,
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: { name: { type: 'string', maxLength: 60 } },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      try {
        const updated = await prisma.channel.updateMany({
          where: { id: request.params.id, tenantId },
          data: { name: request.body.name.trim() },
        });
        if (updated.count === 0) {
          return reply.code(404).send({ error: 'channel_not_found' });
        }
        const row = await prisma.channel.findFirstOrThrow({
          where: { id: request.params.id, tenantId },
          select: channelSelect,
        });
        return toChannelItem(row);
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
