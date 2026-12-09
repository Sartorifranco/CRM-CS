import { Prisma, type AppointmentStatus } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { requireProduct } from '../platform/products';


const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const APPOINTMENTS_LIST_LIMIT = 500;

const APPOINTMENT_STATUSES = ['scheduled', 'cancelled', 'completed'] as const;

interface ListQuery {
  status?: AppointmentStatus;
  from?: string;
  to?: string;
}

interface AppointmentParams {
  id: string;
}

interface CreateAppointmentBody {
  contactId: string;
  conversationId?: string;
  title: string;
  scheduledAt: string;
}

interface UpdateAppointmentBody {
  title?: string;
  scheduledAt?: string;
  status?: AppointmentStatus;
}

const appointmentSelect = {
  id: true,
  title: true,
  scheduledAt: true,
  status: true,
  createdAt: true,
  contactId: true,
  conversationId: true,
  contact: {
    select: {
      id: true,
      name: true,
      externalId: true,
      channel: { select: { type: true } },
    },
  },
} satisfies Prisma.AppointmentSelect;

type AppointmentRow = Prisma.AppointmentGetPayload<{ select: typeof appointmentSelect }>;

function serializeAppointment(row: AppointmentRow) {
  const { contact, ...rest } = row;
  return {
    ...rest,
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
  required: ['contactId', 'title', 'scheduledAt'],
  properties: {
    contactId: { type: 'string', pattern: UUID_PATTERN },
    conversationId: { type: 'string', pattern: UUID_PATTERN },
    title: { type: 'string', minLength: 1, maxLength: 200 },
    scheduledAt: { type: 'string', minLength: 1, maxLength: 40 },
  },
} as const;

const updateBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 },
    scheduledAt: { type: 'string', minLength: 1, maxLength: 40 },
    status: { type: 'string', enum: [...APPOINTMENT_STATUSES] },
  },
} as const;

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2025') {
      void reply.code(404).send({ error: 'appointment_not_found' });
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

function parseDate(value: string): Date | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function registerAppointmentRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.get<{ Querystring: ListQuery }>(
    '/appointments',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: [...APPOINTMENT_STATUSES] },
            from: { type: 'string', minLength: 1, maxLength: 40 },
            to: { type: 'string', minLength: 1, maxLength: 40 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const from = request.query.from !== undefined ? parseDate(request.query.from) : undefined;
      const to = request.query.to !== undefined ? parseDate(request.query.to) : undefined;
      if (from === null || to === null) {
        return reply.code(400).send({ error: 'invalid_query' });
      }

      const scheduledAt: Prisma.DateTimeFilter = {};
      if (from) {
        scheduledAt.gte = from;
      }
      if (to) {
        scheduledAt.lte = to;
      }

      try {
        const rows = await prisma.appointment.findMany({
          where: {
            tenantId,
            ...(request.query.status ? { status: request.query.status } : {}),
            ...(from || to ? { scheduledAt } : {}),
          },
          orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
          take: APPOINTMENTS_LIST_LIMIT,
          select: appointmentSelect,
        });
        return rows.map(serializeAppointment);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Body: CreateAppointmentBody }>(
    '/appointments',
    { schema: { body: createBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const title = request.body.title.trim();
      const scheduledAt = parseDate(request.body.scheduledAt);
      if (!title || !scheduledAt) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      try {
        const contact = await prisma.contact.findFirst({
          where: { id: request.body.contactId, tenantId },
          select: { id: true },
        });
        if (!contact) {
          return reply.code(404).send({ error: 'contact_not_found' });
        }
        if (request.body.conversationId) {
          const conversation = await prisma.conversation.findFirst({
            where: { id: request.body.conversationId, tenantId },
            select: { id: true },
          });
          if (!conversation) {
            return reply.code(404).send({ error: 'conversation_not_found' });
          }
        }

        const created = await prisma.appointment.create({
          data: {
            tenantId,
            contactId: contact.id,
            conversationId: request.body.conversationId ?? null,
            title,
            scheduledAt,
          },
          select: appointmentSelect,
        });
        return reply.code(201).send(serializeAppointment(created));
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.put<{ Params: AppointmentParams; Body: UpdateAppointmentBody }>(
    '/appointments/:id',
    { schema: { params: idParamsSchema, body: updateBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const data: Prisma.AppointmentUncheckedUpdateInput = {};
      if (request.body.title !== undefined) {
        const title = request.body.title.trim();
        if (!title) {
          return reply.code(400).send({ error: 'invalid_body' });
        }
        data.title = title;
      }
      if (request.body.scheduledAt !== undefined) {
        const scheduledAt = parseDate(request.body.scheduledAt);
        if (!scheduledAt) {
          return reply.code(400).send({ error: 'invalid_body' });
        }
        data.scheduledAt = scheduledAt;
      }
      if (request.body.status !== undefined) {
        data.status = request.body.status;
      }

      try {
        const existing = await prisma.appointment.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'appointment_not_found' });
        }
        const updated = await prisma.appointment.update({
          where: { id: existing.id },
          data,
          select: appointmentSelect,
        });
        return serializeAppointment(updated);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: AppointmentParams }>(
    '/appointments/:id',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const deleted = await prisma.appointment.deleteMany({
          where: { id: request.params.id, tenantId },
        });
        if (deleted.count === 0) {
          return reply.code(404).send({ error: 'appointment_not_found' });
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
