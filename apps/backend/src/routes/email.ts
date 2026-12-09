import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { encryptSecret } from '../lib/secrets';
import { prisma } from '../db/prisma';
import { requireTenantAdmin } from '../lib/tenant-admin';
import { recordAudit } from '../lib/audit-log';
import { EmailChannelError, emailAdapter } from '../channels/email/EmailAdapter';
import { isQueueUnavailable } from '../queues/email';
import { requireProduct } from '../platform/products';


const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

interface ConnectBody {
  channelId?: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  user: string;
  password: string;
}

class ChannelNotFoundError extends Error {
  constructor() {
    super('channel_not_found');
    this.name = 'ChannelNotFoundError';
  }
}

function emailConfig(body: ConnectBody): {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  user: string;
  password: string;
} {
  return {
    imapHost: body.imapHost,
    imapPort: body.imapPort,
    smtpHost: body.smtpHost,
    smtpPort: body.smtpPort,
    user: body.user,
    password: body.password,
  };
}

async function upsertEmailChannel(
  tenantId: string,
  body: ConnectBody,
  status: 'disconnected' | 'error',
): Promise<{ id: string }> {
  const requestedId = body.channelId;
  const existing = requestedId
    ? await prisma.channel.findFirst({
        where: { id: requestedId, tenantId, type: 'email' },
      })
    : await prisma.channel.findFirst({
        where: { tenantId, type: 'email' },
        orderBy: { id: 'asc' },
      });

  if (requestedId && !existing) {
    throw new ChannelNotFoundError();
  }

  const config = { ...emailConfig(body), password: encryptSecret(body.password) };
  const channel = existing
    ? await prisma.channel.update({
        where: { id: existing.id },
        data: { status, config },
      })
    : await prisma.channel.create({
        data: {
          tenantId,
          type: 'email',
          status,
          config,
        },
      });
  return { id: channel.id };
}

function isUnavailableDatabase(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return (
      error.code === 'P1000' ||
      error.code === 'P1001' ||
      error.code === 'P1003' ||
      error.code === 'P1017' ||
      error.code === 'P2003' ||
      error.code === 'P2021' ||
      error.code === 'P2023'
    );
  }
  return false;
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
    if (error.code === 'P1000' || error.code === 'P1001' || error.code === 'P1003' || error.code === 'P1017' || error.code === 'P2021') {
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

export async function registerEmailRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.post<{ Body: ConnectBody }>(
    '/channels/email/connect',
    {
      preHandler: requireTenantAdmin,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['imapHost', 'imapPort', 'smtpHost', 'smtpPort', 'user', 'password'],
          properties: {
            channelId: { type: 'string', pattern: UUID_PATTERN },
            imapHost: { type: 'string', minLength: 1, maxLength: 253 },
            imapPort: { type: 'integer', minimum: 1, maximum: 65535 },
            smtpHost: { type: 'string', minLength: 1, maxLength: 253 },
            smtpPort: { type: 'integer', minimum: 1, maximum: 65535 },
            user: { type: 'string', minLength: 1, maxLength: 320 },
            password: { type: 'string', minLength: 1, maxLength: 1024 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const credentials = emailConfig(request.body);

      try {
        await emailAdapter.checkImap(tenantId, credentials);
      } catch (error) {
        if (error instanceof EmailChannelError) {
          try {
            await upsertEmailChannel(tenantId, request.body, 'error');
          } catch (persistError) {
            if (!(persistError instanceof ChannelNotFoundError) && !isUnavailableDatabase(persistError)) {
              console.error('No se pudo guardar el canal de email en error', persistError);
            }
          }
          return reply.code(400).send({ error: error.code, message: error.message });
        }
        throw error;
      }

      try {
        await emailAdapter.checkSmtp(credentials);
      } catch (error) {
        emailAdapter.discardLogin(credentials);
        if (error instanceof EmailChannelError) {
          try {
            await upsertEmailChannel(tenantId, request.body, 'error');
          } catch (persistError) {
            if (!(persistError instanceof ChannelNotFoundError) && !isUnavailableDatabase(persistError)) {
              console.error('No se pudo guardar el canal de email en error', persistError);
            }
          }
          return reply.code(400).send({ error: error.code, message: error.message });
        }
        throw error;
      }

      try {
        const channel = await upsertEmailChannel(tenantId, request.body, 'disconnected');
        await emailAdapter.connect(tenantId, {
          ...credentials,
          channelId: channel.id,
        });
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'channel.connected',
          entityType: 'channel',
          entityId: channel.id,
          metadata: { type: 'email' },
        });
        return reply.code(200).send({
          channelId: channel.id,
          status: await emailAdapter.getStatus(tenantId),
        });
      } catch (error) {
        emailAdapter.discardLogin(credentials);
        if (error instanceof ChannelNotFoundError) {
          return reply.code(404).send({ error: 'channel_not_found' });
        }
        if (error instanceof EmailChannelError) {
          return reply.code(400).send({ error: error.code, message: error.message });
        }
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Body: Omit<ConnectBody, 'channelId'> }>(
    '/channels/email/test',
    {
      preHandler: requireTenantAdmin,
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['imapHost', 'imapPort', 'smtpHost', 'smtpPort', 'user', 'password'],
          properties: {
            imapHost: { type: 'string', minLength: 1, maxLength: 253 },
            imapPort: { type: 'integer', minimum: 1, maximum: 65535 },
            smtpHost: { type: 'string', minLength: 1, maxLength: 253 },
            smtpPort: { type: 'integer', minimum: 1, maximum: 65535 },
            user: { type: 'string', minLength: 1, maxLength: 320 },
            password: { type: 'string', minLength: 1, maxLength: 1024 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const credentials = emailConfig(request.body);

      // testImap (no checkImap): un fallo de prueba no tiene que cortar la sesión ya conectada.
      try {
        await emailAdapter.testImap(credentials);
        await emailAdapter.checkSmtp(credentials);
        return reply.code(200).send({ ok: true });
      } catch (error) {
        if (error instanceof EmailChannelError) {
          return reply.code(400).send({ error: error.code, message: error.message });
        }
        throw error;
      }
    },
  );

  app.post(
    '/channels/email/disconnect',
    { preHandler: requireTenantAdmin },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const channel = await prisma.channel.findFirst({
          where: { tenantId, type: 'email' },
          orderBy: { id: 'asc' },
        });
        if (!channel) {
          return reply.code(404).send({ error: 'channel_not_found' });
        }

        await emailAdapter.disconnect(tenantId);
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'channel.disconnected',
          entityType: 'channel',
          entityId: channel.id,
          metadata: { type: 'email' },
        });
        return reply.code(200).send({
          channelId: channel.id,
          status: await emailAdapter.getStatus(tenantId),
        });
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
