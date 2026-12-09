import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 300;

interface ListQuery {
  entityType?: string;
  entityId?: string;
  limit?: number;
}

function listLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_LIMIT;
  }
  const rounded = Math.floor(value);
  if (rounded < 1) {
    return DEFAULT_LIMIT;
  }
  // Tope defensivo, igual que el take fijo de /conversations y /deals:
  // un tenant con mucho historial no puede pedir una respuesta sin límite.
  return Math.min(rounded, MAX_LIMIT);
}

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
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

export async function registerAuditLogRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: ListQuery }>(
    '/audit-log',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            entityType: { type: 'string', minLength: 1, maxLength: 64 },
            entityId: { type: 'string', minLength: 1, maxLength: 200 },
            limit: { type: 'integer', minimum: 1 },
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
        return await prisma.auditLog.findMany({
          where: {
            tenantId,
            ...(request.query.entityType ? { entityType: request.query.entityType } : {}),
            ...(request.query.entityId ? { entityId: request.query.entityId } : {}),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: listLimit(request.query.limit),
          select: {
            id: true,
            action: true,
            entityType: true,
            entityId: true,
            metadata: true,
            createdAt: true,
            actor: { select: { id: true, name: true } },
          },
        });
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );
}
