import { Prisma, type FollowUpTaskStatus } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { requireProduct } from '../platform/products';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const TASKS_LIST_LIMIT = 200;

const TASK_STATUSES = ['pending', 'done'] as const;

type TaskStatusFilter = (typeof TASK_STATUSES)[number];

interface ListQuery {
  status?: TaskStatusFilter;
  assignedToMe?: boolean;
  dealId?: string;
}

interface TaskParams {
  id: string;
}

interface CreateTaskBody {
  title: string;
  dueAt: string;
  conversationId?: string;
  dealId?: string;
  assignedUserId?: string;
}

interface UpdateTaskBody {
  title?: string;
  dueAt?: string;
  status?: FollowUpTaskStatus;
  assignedUserId?: string | null;
}

const taskSelect = {
  id: true,
  title: true,
  dueAt: true,
  status: true,
  createdAt: true,
  conversationId: true,
  dealId: true,
  assignedUserId: true,
  assignedUser: { select: { id: true, name: true } },
  conversation: {
    select: {
      id: true,
      channel: { select: { type: true } },
      contact: { select: { name: true, externalId: true } },
    },
  },
  deal: { select: { id: true, title: true } },
} satisfies Prisma.FollowUpTaskSelect;

type TaskRow = Prisma.FollowUpTaskGetPayload<{ select: typeof taskSelect }>;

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
  required: ['title', 'dueAt'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 },
    dueAt: { type: 'string', minLength: 1, maxLength: 40 },
    conversationId: { type: 'string', pattern: UUID_PATTERN },
    dealId: { type: 'string', pattern: UUID_PATTERN },
    assignedUserId: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

const updateBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 },
    dueAt: { type: 'string', minLength: 1, maxLength: 40 },
    status: { type: 'string', enum: [...TASK_STATUSES] },
    assignedUserId: {
      anyOf: [{ type: 'string', pattern: UUID_PATTERN }, { type: 'null' }],
    },
  },
} as const;

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2025') {
      void reply.code(404).send({ error: 'task_not_found' });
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

function parseDueAt(value: string): Date | null {
  const dueAt = new Date(value);
  if (Number.isNaN(dueAt.getTime())) {
    return null;
  }
  return dueAt;
}

function compareTasks(a: TaskRow, b: TaskRow): number {
  if (a.status !== b.status) {
    return a.status === 'pending' ? -1 : 1;
  }
  const byDue = a.dueAt.getTime() - b.dueAt.getTime();
  if (byDue !== 0) {
    return byDue;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export async function registerTaskRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (scoped) => {
    scoped.addHook('preHandler', requireProduct('crm'));

    scoped.get<{ Querystring: ListQuery }>(
      '/tasks',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: { type: 'string', enum: [...TASK_STATUSES] },
              assignedToMe: { type: 'boolean' },
              dealId: { type: 'string', pattern: UUID_PATTERN },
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
          const rows = await prisma.followUpTask.findMany({
            where: {
              tenantId,
              ...(request.query.status ? { status: request.query.status } : {}),
              ...(request.query.assignedToMe ? { assignedUserId: request.user.userId } : {}),
              ...(request.query.dealId ? { dealId: request.query.dealId } : {}),
            },
            orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
            take: TASKS_LIST_LIMIT,
            select: taskSelect,
          });
          // Pendientes primero, las más próximas (aunque ya hayan vencido) arriba.
          rows.sort(compareTasks);
          return rows;
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.post<{ Body: CreateTaskBody }>(
      '/tasks',
      { schema: { body: createBodySchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        const title = request.body.title.trim();
        if (!title) {
          return reply.code(400).send({ error: 'invalid_body' });
        }
        const dueAt = parseDueAt(request.body.dueAt);
        if (!dueAt) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        try {
          const created = await prisma.$transaction(async (tx) => {
            if (request.body.conversationId) {
              const conversation = await tx.conversation.findFirst({
                where: { id: request.body.conversationId, tenantId },
                select: { id: true },
              });
              if (!conversation) {
                return { error: 'conversation_not_found' as const };
              }
            }

            if (request.body.dealId) {
              const deal = await tx.deal.findFirst({
                where: { id: request.body.dealId, tenantId },
                select: { id: true },
              });
              if (!deal) {
                return { error: 'deal_not_found' as const };
              }
            }

            if (request.body.assignedUserId) {
              const assignee = await tx.user.findFirst({
                where: { id: request.body.assignedUserId, tenantId },
                select: { id: true },
              });
              if (!assignee) {
                return { error: 'user_not_found' as const };
              }
            }

            const task = await tx.followUpTask.create({
              data: {
                tenantId,
                title,
                dueAt,
                conversationId: request.body.conversationId ?? null,
                dealId: request.body.dealId ?? null,
                assignedUserId: request.body.assignedUserId ?? null,
              },
              select: taskSelect,
            });
            return { task };
          });

          if ('error' in created) {
            return reply.code(404).send({ error: created.error });
          }
          return reply.code(201).send(created.task);
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.put<{ Params: TaskParams; Body: UpdateTaskBody }>(
      '/tasks/:id',
      { schema: { params: idParamsSchema, body: updateBodySchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        const title = request.body.title?.trim();
        if (request.body.title !== undefined && !title) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        let dueAt: Date | undefined;
        if (request.body.dueAt !== undefined) {
          const parsed = parseDueAt(request.body.dueAt);
          if (!parsed) {
            return reply.code(400).send({ error: 'invalid_body' });
          }
          dueAt = parsed;
        }

        try {
          const existing = await prisma.followUpTask.findFirst({
            where: { id: request.params.id, tenantId },
            select: { id: true },
          });
          if (!existing) {
            return reply.code(404).send({ error: 'task_not_found' });
          }

          if (request.body.assignedUserId) {
            const assignee = await prisma.user.findFirst({
              where: { id: request.body.assignedUserId, tenantId },
              select: { id: true },
            });
            if (!assignee) {
              return reply.code(404).send({ error: 'user_not_found' });
            }
          }

          const data: Prisma.FollowUpTaskUncheckedUpdateInput = {};
          if (title !== undefined) {
            data.title = title;
          }
          if (dueAt !== undefined) {
            data.dueAt = dueAt;
          }
          if (request.body.status !== undefined) {
            data.status = request.body.status;
          }
          if (request.body.assignedUserId !== undefined) {
            data.assignedUserId = request.body.assignedUserId;
          }

          return await prisma.followUpTask.update({
            where: { id: existing.id },
            data,
            select: taskSelect,
          });
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.delete<{ Params: TaskParams }>(
      '/tasks/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        try {
          const deleted = await prisma.followUpTask.deleteMany({
            where: { id: request.params.id, tenantId },
          });
          if (deleted.count === 0) {
            return reply.code(404).send({ error: 'task_not_found' });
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
