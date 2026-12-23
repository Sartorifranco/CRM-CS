import { Prisma, type DealStage } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { requireProduct } from '../platform/products';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const DEALS_LIST_LIMIT = 200;

const DEAL_STAGES = ['new', 'qualifying', 'proposal', 'negotiation', 'won', 'lost'] as const;

const CLOSED_STAGES: DealStage[] = ['won', 'lost'];

type DealStageFilter = (typeof DEAL_STAGES)[number];

interface ListQuery {
  stage?: DealStageFilter;
  assignedToMe?: boolean;
}

interface DealParams {
  id: string;
}

interface CreateDealBody {
  contactId: string;
  title: string;
  value: number;
  stage?: DealStage;
  conversationId?: string;
  notes?: string;
}

interface UpdateDealBody {
  title?: string;
  value?: number;
  stage?: DealStage;
  notes?: string;
  assignedUserId?: string | null;
}

const dealSelect = {
  id: true,
  title: true,
  value: true,
  stage: true,
  notes: true,
  closedAt: true,
  createdAt: true,
  updatedAt: true,
  contactId: true,
  conversationId: true,
  assignedUserId: true,
  contact: {
    select: {
      id: true,
      name: true,
      externalId: true,
      channel: { select: { type: true } },
    },
  },
  assignedUser: { select: { id: true, name: true } },
} satisfies Prisma.DealSelect;

type DealRow = Prisma.DealGetPayload<{ select: typeof dealSelect }>;

function serializeDeal(row: DealRow) {
  const { contact, ...rest } = row;
  return {
    ...rest,
    value: Number(rest.value),
    contact: {
      id: contact.id,
      name: contact.name,
      externalId: contact.externalId,
      channelType: contact.channel?.type ?? null,
    },
  };
}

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
  required: ['contactId', 'title', 'value'],
  properties: {
    contactId: { type: 'string', pattern: UUID_PATTERN },
    title: { type: 'string', minLength: 1, maxLength: 200 },
    value: { type: 'integer', minimum: 0, maximum: 9_000_000_000_000 },
    stage: { type: 'string', enum: [...DEAL_STAGES] },
    conversationId: { type: 'string', pattern: UUID_PATTERN },
    notes: { type: 'string', maxLength: 20000 },
  },
} as const;

const updateBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 },
    value: { type: 'integer', minimum: 0, maximum: 9_000_000_000_000 },
    stage: { type: 'string', enum: [...DEAL_STAGES] },
    notes: { type: 'string', maxLength: 20000 },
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
      void reply.code(404).send({ error: 'deal_not_found' });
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

function isClosedStage(stage: DealStage): boolean {
  return CLOSED_STAGES.includes(stage);
}

export async function registerDealRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (scoped) => {
    scoped.addHook('preHandler', requireProduct('crm'));

    scoped.get<{ Querystring: ListQuery }>(
      '/deals',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              stage: { type: 'string', enum: [...DEAL_STAGES] },
              assignedToMe: { type: 'boolean' },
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
          const rows = await prisma.deal.findMany({
            where: {
              tenantId,
              ...(request.query.stage
                ? { stage: request.query.stage }
                : { stage: { notIn: CLOSED_STAGES } }),
              ...(request.query.assignedToMe ? { assignedUserId: request.user.userId } : {}),
            },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: DEALS_LIST_LIMIT,
            select: dealSelect,
          });
          return rows.map(serializeDeal);
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.post<{ Body: CreateDealBody }>(
      '/deals',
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

        const stage = request.body.stage ?? 'new';

        try {
          const created = await prisma.$transaction(async (tx) => {
            const contact = await tx.contact.findFirst({
              where: { id: request.body.contactId, tenantId },
              select: { id: true },
            });
            if (!contact) {
              return { error: 'contact_not_found' as const };
            }

            if (request.body.conversationId) {
              const conversation = await tx.conversation.findFirst({
                where: { id: request.body.conversationId, tenantId },
                select: { id: true },
              });
              if (!conversation) {
                return { error: 'conversation_not_found' as const };
              }
            }

            const deal = await tx.deal.create({
              data: {
                tenantId,
                contactId: contact.id,
                conversationId: request.body.conversationId ?? null,
                title,
                value: BigInt(request.body.value),
                stage,
                notes: request.body.notes ?? '',
                closedAt: isClosedStage(stage) ? new Date() : null,
              },
              select: dealSelect,
            });
            return { deal };
          });

          if ('error' in created) {
            return reply.code(404).send({ error: created.error });
          }
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'deal.created',
            entityType: 'deal',
            entityId: created.deal.id,
          });
          return reply.code(201).send(serializeDeal(created.deal));
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.get<{ Params: DealParams }>(
      '/deals/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        try {
          const deal = await prisma.deal.findFirst({
            where: { id: request.params.id, tenantId },
            select: dealSelect,
          });
          if (!deal) {
            return reply.code(404).send({ error: 'deal_not_found' });
          }
          return serializeDeal(deal);
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.put<{ Params: DealParams; Body: UpdateDealBody }>(
      '/deals/:id',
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

        try {
          const existing = await prisma.deal.findFirst({
            where: { id: request.params.id, tenantId },
            select: { id: true, stage: true, closedAt: true, assignedUserId: true },
          });
          if (!existing) {
            return reply.code(404).send({ error: 'deal_not_found' });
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

          const data: Prisma.DealUncheckedUpdateInput = {};
          if (title !== undefined) {
            data.title = title;
          }
          if (request.body.value !== undefined) {
            data.value = BigInt(request.body.value);
          }
          if (request.body.notes !== undefined) {
            data.notes = request.body.notes;
          }
          if (request.body.assignedUserId !== undefined) {
            data.assignedUserId = request.body.assignedUserId;
          }
          if (request.body.stage !== undefined) {
            data.stage = request.body.stage;
            if (isClosedStage(request.body.stage) && !existing.closedAt) {
              data.closedAt = new Date();
            } else if (!isClosedStage(request.body.stage) && isClosedStage(existing.stage)) {
              data.closedAt = null;
            }
          }

          const deal = await prisma.deal.update({
            where: { id: existing.id },
            data,
            select: dealSelect,
          });

          if (request.body.stage !== undefined && request.body.stage !== existing.stage) {
            await recordAudit({
              tenantId,
              actorUserId: request.user.userId,
              action: 'deal.stage_changed',
              entityType: 'deal',
              entityId: existing.id,
              metadata: { from: existing.stage, to: request.body.stage },
            });
          }
          if (
            request.body.assignedUserId !== undefined &&
            request.body.assignedUserId !== existing.assignedUserId
          ) {
            await recordAudit({
              tenantId,
              actorUserId: request.user.userId,
              action: 'deal.assigned',
              entityType: 'deal',
              entityId: existing.id,
              metadata: { from: existing.assignedUserId, to: request.body.assignedUserId },
            });
          }

          return serializeDeal(deal);
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.delete<{ Params: DealParams }>(
      '/deals/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        try {
          const deleted = await prisma.deal.deleteMany({
            where: { id: request.params.id, tenantId },
          });
          if (deleted.count === 0) {
            return reply.code(404).send({ error: 'deal_not_found' });
          }
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'deal.deleted',
            entityType: 'deal',
            entityId: request.params.id,
          });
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
