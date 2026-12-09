import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { requireProduct } from '../platform/products';


const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const DEFAULT_TAG_COLOR = '#6366f1';
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

interface TagParams {
  id: string;
}

interface CreateTagBody {
  name: string;
  color?: string;
}

const tagSelect = {
  id: true,
  name: true,
  color: true,
} satisfies Prisma.TagSelect;

const idParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

const createBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 40 },
    color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
  },
} as const;

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      void reply.code(409).send({ error: 'tag_already_exists' });
      return true;
    }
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

export async function registerTagRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.get('/tags', async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    try {
      return await prisma.tag.findMany({
        where: { tenantId },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: tagSelect,
      });
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });

  app.post<{ Body: CreateTagBody }>(
    '/tags',
    { schema: { body: createBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const name = request.body.name.trim();
      if (!name) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      const color = request.body.color ?? DEFAULT_TAG_COLOR;
      if (!HEX_COLOR.test(color)) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      try {
        const tag = await prisma.tag.create({
          data: { tenantId, name, color },
          select: tagSelect,
        });
        return reply.code(201).send(tag);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: TagParams }>(
    '/tags/:id',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const deleted = await prisma.tag.deleteMany({
          where: { id: request.params.id, tenantId },
        });
        if (deleted.count === 0) {
          return reply.code(404).send({ error: 'tag_not_found' });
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
  });
}
