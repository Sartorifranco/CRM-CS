import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { isBuiltInActionName } from '../ai/actions';
import { encryptHeaders } from '../lib/secrets';
import { prisma } from '../db/prisma';
import { validateActionUrl } from '../lib/action-url';
import { isTenantAdmin } from '../lib/tenant-admin';
import { requireProduct } from '../platform/products';


const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

interface CustomActionBody {
  name: string;
  description: string;
  url: string;
  method?: (typeof METHODS)[number];
  headers?: Record<string, string>;
  paramsSchema: Record<string, unknown>;
}

type CustomActionUpdateBody = Partial<CustomActionBody>;

interface CustomActionParams {
  id: string;
}

const customActionSelect = {
  id: true,
  name: true,
  description: true,
  url: true,
  method: true,
  headersJson: true,
  paramsSchema: true,
  createdAt: true,
} satisfies Prisma.CustomActionSelect;

type CustomActionRow = Prisma.CustomActionGetPayload<{ select: typeof customActionSelect }>;

const idParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

const fieldsSchema = {
  name: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' },
  description: { type: 'string', minLength: 1, maxLength: 2000 },
  url: { type: 'string', minLength: 1, maxLength: 2000 },
  method: { type: 'string', enum: [...METHODS] },
  headers: { type: 'object', additionalProperties: { type: 'string', maxLength: 2000 } },
  paramsSchema: { type: 'object' },
} as const;

const createBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'description', 'url', 'paramsSchema'],
  properties: fieldsSchema,
} as const;

const updateBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: fieldsSchema,
} as const;

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      void reply.code(409).send({
        error: 'name_taken',
        message: 'Ya hay una acción con ese nombre.',
      });
      return true;
    }
    if (error.code === 'P2025') {
      void reply.code(404).send({ error: 'custom_action_not_found' });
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

/** Los valores de los headers (ej. una API key) no salen nunca por la API: solo los nombres. */
function publicView(row: CustomActionRow) {
  const headers =
    typeof row.headersJson === 'object' && row.headersJson !== null && !Array.isArray(row.headersJson)
      ? Object.keys(row.headersJson)
      : [];
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    url: row.url,
    method: row.method,
    headerNames: headers,
    paramsSchema: row.paramsSchema,
    createdAt: row.createdAt,
  };
}

/** Devuelve el JSON Schema normalizado (con `type: 'object'`) o un mensaje de error. */
function normalizeParamsSchema(value: Record<string, unknown>): { schema: Record<string, unknown> } | { message: string } {
  if (Array.isArray(value)) {
    return { message: 'paramsSchema tiene que ser un objeto JSON Schema.' };
  }
  if (value.type !== undefined && value.type !== 'object') {
    return { message: 'paramsSchema tiene que describir un objeto (type: "object").' };
  }
  if (
    value.properties !== undefined &&
    (typeof value.properties !== 'object' || value.properties === null || Array.isArray(value.properties))
  ) {
    return { message: 'paramsSchema.properties tiene que ser un objeto.' };
  }
  return { schema: { ...value, type: 'object' } };
}

function validateName(name: string): string | null {
  if (isBuiltInActionName(name)) {
    return 'Ese nombre está reservado para una acción propia del sistema.';
  }
  return null;
}

export async function registerCustomActionRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.get('/custom-actions', async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    try {
      const rows = await prisma.customAction.findMany({
        where: { tenantId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: customActionSelect,
      });
      return rows.map(publicView);
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });

  app.post<{ Body: CustomActionBody }>(
    '/custom-actions',
    { schema: { body: createBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId || !request.user?.userId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const description = request.body.description.trim();
      const url = request.body.url.trim();
      if (!description || !url) {
        return reply.code(400).send({ error: 'invalid_body' });
      }
      const nameError = validateName(request.body.name);
      if (nameError) {
        return reply.code(400).send({ error: 'reserved_name', message: nameError });
      }
      const urlError = validateActionUrl(url);
      if (urlError) {
        return reply.code(400).send({ error: 'invalid_url', message: urlError });
      }
      const schema = normalizeParamsSchema(request.body.paramsSchema);
      if ('message' in schema) {
        return reply.code(400).send({ error: 'invalid_params_schema', message: schema.message });
      }

      try {
        if (!(await isTenantAdmin(request.user.userId, tenantId))) {
          return reply.code(403).send({ error: 'forbidden' });
        }
        const created = await prisma.customAction.create({
          data: {
            tenantId,
            name: request.body.name,
            description,
            url,
            method: request.body.method ?? 'POST',
            headersJson: encryptHeaders(request.body.headers ?? {}),
            paramsSchema: schema.schema as Prisma.InputJsonValue,
          },
          select: customActionSelect,
        });
        return reply.code(201).send(publicView(created));
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.put<{ Params: CustomActionParams; Body: CustomActionUpdateBody }>(
    '/custom-actions/:id',
    { schema: { params: idParamsSchema, body: updateBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId || !request.user?.userId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const data: Prisma.CustomActionUncheckedUpdateInput = {};
      if (request.body.name !== undefined) {
        const nameError = validateName(request.body.name);
        if (nameError) {
          return reply.code(400).send({ error: 'reserved_name', message: nameError });
        }
        data.name = request.body.name;
      }
      if (request.body.description !== undefined) {
        const description = request.body.description.trim();
        if (!description) {
          return reply.code(400).send({ error: 'invalid_body' });
        }
        data.description = description;
      }
      if (request.body.url !== undefined) {
        const url = request.body.url.trim();
        const urlError = validateActionUrl(url);
        if (urlError) {
          return reply.code(400).send({ error: 'invalid_url', message: urlError });
        }
        data.url = url;
      }
      if (request.body.method !== undefined) {
        data.method = request.body.method;
      }
      if (request.body.headers !== undefined) {
        data.headersJson = encryptHeaders(request.body.headers);
      }
      if (request.body.paramsSchema !== undefined) {
        const schema = normalizeParamsSchema(request.body.paramsSchema);
        if ('message' in schema) {
          return reply.code(400).send({ error: 'invalid_params_schema', message: schema.message });
        }
        data.paramsSchema = schema.schema as Prisma.InputJsonValue;
      }

      try {
        if (!(await isTenantAdmin(request.user.userId, tenantId))) {
          return reply.code(403).send({ error: 'forbidden' });
        }
        const existing = await prisma.customAction.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'custom_action_not_found' });
        }
        const updated = await prisma.customAction.update({
          where: { id: existing.id },
          data,
          select: customActionSelect,
        });
        return publicView(updated);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: CustomActionParams }>(
    '/custom-actions/:id',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId || !request.user?.userId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      try {
        if (!(await isTenantAdmin(request.user.userId, tenantId))) {
          return reply.code(403).send({ error: 'forbidden' });
        }
        const deleted = await prisma.customAction.deleteMany({
          where: { id: request.params.id, tenantId },
        });
        if (deleted.count === 0) {
          return reply.code(404).send({ error: 'custom_action_not_found' });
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
