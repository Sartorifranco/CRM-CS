import { randomBytes } from 'node:crypto';
import { Prisma, type QuoteStatus } from '@prisma/client';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import {
  MAX_QUOTE_ITEMS,
  displayStatus,
  followUpDate,
  followUpTitle,
  quoteSubtotal,
  quoteTotal,
  readQuoteItems,
  validUntilFrom,
  type QuoteItem,
} from '../lib/quotes';
import { requireProduct } from '../platform/products';

const DEFAULT_VALID_DAYS = 15;
const DEFAULT_FOLLOW_UP_DAYS = 2;
const LIST_LIMIT = 300;

const uuid = { type: 'string', format: 'uuid' } as const;
const itemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['description', 'quantity', 'unitPrice'],
  properties: {
    description: { type: 'string', minLength: 1, maxLength: 500 },
    quantity: { type: 'number', exclusiveMinimum: 0, maximum: 1_000_000 },
    unitPrice: { type: 'integer', minimum: 0, maximum: 100_000_000_000 },
  },
} as const;
const editableProps = {
  items: { type: 'array', maxItems: MAX_QUOTE_ITEMS, items: itemSchema },
  discountPercent: { type: 'integer', minimum: 0, maximum: 100 },
  notes: { type: 'string', maxLength: 5000 },
  validDays: { type: 'integer', minimum: 1, maximum: 365 },
} as const;

interface EditableBody {
  items?: QuoteItem[];
  discountPercent?: number;
  notes?: string;
  validDays?: number;
}

interface CreateBody extends EditableBody {
  /** Oportunidad existente, o un contacto para crearle una. */
  dealId?: string;
  contactId?: string;
  conversationId?: string;
  title?: string;
}

const quoteInclude = {
  tenant: { select: { name: true } },
  deal: {
    select: {
      id: true,
      title: true,
      stage: true,
      conversationId: true,
      contact: {
        select: {
          id: true,
          name: true,
          externalId: true,
          channel: { select: { type: true } },
          // La última conversación del cliente, para mandarle el presupuesto por ahí.
          conversations: { orderBy: { lastMessageAt: { sort: 'desc', nulls: 'last' } }, take: 1, select: { id: true } },
        },
      },
    },
  },
} satisfies Prisma.QuoteInclude;

type QuoteRow = Prisma.QuoteGetPayload<{ include: typeof quoteInclude }>;

function serialize(row: QuoteRow, now = new Date()) {
  const items = readQuoteItems(row.items);
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    displayStatus: displayStatus(row.status, row.validUntil, now),
    items,
    subtotal: quoteSubtotal(items),
    discountPercent: row.discountPercent,
    total: Number(row.total),
    notes: row.notes,
    validUntil: row.validUntil,
    publicToken: row.publicToken,
    sentAt: row.sentAt,
    sentVia: row.sentVia,
    respondedAt: row.respondedAt,
    respondedBy: row.respondedBy,
    rejectReason: row.rejectReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deal: {
      id: row.deal.id,
      title: row.deal.title,
      stage: row.deal.stage,
      conversationId: row.deal.conversationId,
    },
    businessName: row.tenant.name,
    /** Por dónde mandarlo: la conversación de la oportunidad o la última del cliente. */
    conversationId: row.deal.conversationId ?? row.deal.contact.conversations[0]?.id ?? null,
    contact: {
      id: row.deal.contact.id,
      name: row.deal.contact.name,
      externalId: row.deal.contact.externalId,
      channelType: row.deal.contact.channel?.type ?? null,
    },
  };
}

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2025') {
      void reply.code(404).send({ error: 'quote_not_found' });
      return true;
    }
    if (error.code === 'P2023') {
      void reply.code(400).send({ error: 'invalid_id' });
      return true;
    }
  }
  return false;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** Crea el presupuesto con el próximo número de la empresa (reintenta si dos se cruzan). */
async function createWithNumber(data: Omit<Prisma.QuoteUncheckedCreateInput, 'number' | 'publicToken'>) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        const last = await tx.quote.aggregate({ where: { tenantId: data.tenantId }, _max: { number: true } });
        return tx.quote.create({
          data: { ...data, number: (last._max.number ?? 0) + 1, publicToken: randomBytes(18).toString('base64url') },
          include: quoteInclude,
        });
      });
    } catch (error) {
      if (attempt < 4 && isUniqueViolation(error)) continue;
      throw error;
    }
  }
}

/** Cierra las tareas de seguimiento pendientes de este presupuesto. */
async function closeFollowUps(tenantId: string, dealId: string, number: number): Promise<void> {
  await prisma.followUpTask.updateMany({
    where: { tenantId, dealId, status: 'pending', title: followUpTitle(number) },
    data: { status: 'done' },
  });
}

/** Aceptado: la oportunidad pasa a ganada con el valor del presupuesto. */
async function markAccepted(row: QuoteRow, by: 'equipo' | 'cliente', actorUserId: string | null) {
  const now = new Date();
  await prisma.$transaction([
    prisma.quote.update({
      where: { id: row.id },
      data: { status: 'accepted', respondedAt: now, respondedBy: by, rejectReason: null },
    }),
    prisma.deal.update({
      where: { id: row.deal.id },
      data: { stage: 'won', value: row.total, closedAt: now },
    }),
  ]);
  await closeFollowUps(row.tenantId, row.deal.id, row.number);
  await recordAudit({
    tenantId: row.tenantId,
    actorUserId,
    action: 'quote.accepted',
    entityType: 'deal',
    entityId: row.deal.id,
    metadata: { number: row.number, total: Number(row.total), by },
  });
}

async function findQuote(tenantId: string, id: string): Promise<QuoteRow | null> {
  return prisma.quote.findFirst({ where: { id, tenantId }, include: quoteInclude });
}

export async function registerQuoteRoutes(app: FastifyInstance): Promise<void> {
  // Página pública del presupuesto: la ve el cliente sin iniciar sesión.
  app.get<{ Params: { token: string } }>(
    '/public/quotes/:token',
    { schema: { params: { type: 'object', required: ['token'], properties: { token: { type: 'string', minLength: 10, maxLength: 64 } } } } },
    async (request, reply) => {
      const row = await prisma.quote.findUnique({
        where: { publicToken: request.params.token },
        include: { ...quoteInclude, tenant: { select: { name: true, businessInfo: true } } },
      });
      if (!row || row.status === 'draft') {
        return reply.code(404).send({ error: 'quote_not_found' });
      }
      const info = (row.tenant.businessInfo ?? {}) as Record<string, unknown>;
      const text = (key: string) => (typeof info[key] === 'string' ? (info[key] as string) : '');
      const quote = serialize(row);
      return {
        business: {
          name: row.tenant.name,
          zona: text('zona'),
          horarios: text('horarios'),
          web: text('web'),
          mediosDePago: text('mediosDePago'),
        },
        number: quote.number,
        displayStatus: quote.displayStatus,
        items: quote.items,
        subtotal: quote.subtotal,
        discountPercent: quote.discountPercent,
        total: quote.total,
        notes: quote.notes,
        validUntil: quote.validUntil,
        sentAt: quote.sentAt,
        contactName: quote.contact.name,
      };
    },
  );

  app.post<{ Params: { token: string } }>(
    '/public/quotes/:token/accept',
    { schema: { params: { type: 'object', required: ['token'], properties: { token: { type: 'string', minLength: 10, maxLength: 64 } } } } },
    async (request, reply) => {
      const row = await prisma.quote.findUnique({ where: { publicToken: request.params.token }, include: quoteInclude });
      if (!row || row.status === 'draft') {
        return reply.code(404).send({ error: 'quote_not_found' });
      }
      const status = displayStatus(row.status, row.validUntil);
      if (status === 'accepted') {
        return { displayStatus: 'accepted' };
      }
      if (status !== 'sent') {
        return reply.code(409).send({
          error: 'quote_not_open',
          message: status === 'expired' ? 'Este presupuesto venció. Pedí uno actualizado.' : 'Este presupuesto ya no está vigente.',
        });
      }
      await markAccepted(row, 'cliente', null);
      return { displayStatus: 'accepted' };
    },
  );

  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

    app.get<{ Querystring: { status?: string; dealId?: string } }>(
      '/quotes',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: { type: 'string', enum: ['draft', 'sent', 'expired', 'accepted', 'rejected'] },
              dealId: uuid,
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const now = new Date();
        const wanted = request.query.status;
        const where: Prisma.QuoteWhereInput = { tenantId };
        if (request.query.dealId) where.dealId = request.query.dealId;
        if (wanted === 'expired') {
          Object.assign(where, { status: 'sent', validUntil: { lt: now } });
        } else if (wanted === 'sent') {
          Object.assign(where, { status: 'sent', OR: [{ validUntil: null }, { validUntil: { gte: now } }] });
        } else if (wanted) {
          where.status = wanted as QuoteStatus;
        }
        try {
          const rows = await prisma.quote.findMany({
            where,
            include: quoteInclude,
            orderBy: { number: 'desc' },
            take: LIST_LIMIT,
          });
          return rows.map((row) => serialize(row, now));
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    /** Números para la pantalla de Ventas: este mes y lo que pide seguimiento hoy. */
    app.get('/quotes/summary', async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
      const now = new Date();
      // Primer día del mes en hora argentina.
      const local = new Date(now.getTime() - 3 * 3600_000);
      const monthStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1, 3));
      const followUpBefore = new Date(now.getTime() - DEFAULT_FOLLOW_UP_DAYS * 86_400_000);
      try {
        const [sent, accepted, open, waiting, expired] = await Promise.all([
          prisma.quote.aggregate({
            where: { tenantId, sentAt: { gte: monthStart } },
            _count: true,
            _sum: { total: true },
          }),
          prisma.quote.aggregate({
            where: { tenantId, status: 'accepted', respondedAt: { gte: monthStart } },
            _count: true,
            _sum: { total: true },
          }),
          prisma.quote.aggregate({
            where: { tenantId, status: 'sent', OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
            _count: true,
            _sum: { total: true },
          }),
          prisma.quote.count({
            where: {
              tenantId,
              status: 'sent',
              sentAt: { lt: followUpBefore },
              OR: [{ validUntil: null }, { validUntil: { gte: now } }],
            },
          }),
          prisma.quote.count({ where: { tenantId, status: 'sent', validUntil: { lt: now } } }),
        ]);
        return {
          sentThisMonth: { count: sent._count, total: Number(sent._sum.total ?? 0) },
          acceptedThisMonth: { count: accepted._count, total: Number(accepted._sum.total ?? 0) },
          open: { count: open._count, total: Number(open._sum.total ?? 0) },
          waitingFollowUp: waiting,
          expired,
        };
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    });

    app.get<{ Params: { id: string } }>(
      '/quotes/:id',
      { schema: { params: { type: 'object', required: ['id'], properties: { id: uuid } } } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const row = await findQuote(tenantId, request.params.id);
        if (!row) return reply.code(404).send({ error: 'quote_not_found' });
        return serialize(row);
      },
    );

    app.post<{ Body: CreateBody }>(
      '/quotes',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ...editableProps,
              dealId: uuid,
              contactId: uuid,
              conversationId: uuid,
              title: { type: 'string', minLength: 1, maxLength: 200 },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const body = request.body;
        try {
          let dealId = body.dealId;
          if (dealId) {
            const deal = await prisma.deal.findFirst({ where: { id: dealId, tenantId }, select: { id: true } });
            if (!deal) return reply.code(404).send({ error: 'deal_not_found' });
          } else {
            if (!body.contactId) {
              return reply.code(400).send({ error: 'invalid_body', message: 'Falta el cliente del presupuesto.' });
            }
            const contact = await prisma.contact.findFirst({
              where: { id: body.contactId, tenantId },
              select: { id: true, name: true },
            });
            if (!contact) return reply.code(404).send({ error: 'contact_not_found' });
            let conversationId: string | null = null;
            if (body.conversationId) {
              const conversation = await prisma.conversation.findFirst({
                where: { id: body.conversationId, tenantId, contactId: contact.id },
                select: { id: true },
              });
              if (!conversation) return reply.code(404).send({ error: 'conversation_not_found' });
              conversationId = conversation.id;
            }
            // Si el cliente ya tiene una oportunidad abierta, el presupuesto va ahí.
            const open = await prisma.deal.findFirst({
              where: { tenantId, contactId: contact.id, stage: { notIn: ['won', 'lost'] } },
              orderBy: { updatedAt: 'desc' },
              select: { id: true, conversationId: true },
            });
            if (open) {
              dealId = open.id;
              if (!open.conversationId && conversationId) {
                await prisma.deal.update({ where: { id: open.id }, data: { conversationId } });
              }
            } else {
              const deal = await prisma.deal.create({
                data: {
                  tenantId,
                  contactId: contact.id,
                  conversationId,
                  title: body.title?.trim() || `Presupuesto para ${contact.name?.trim() || 'cliente'}`,
                  stage: 'qualifying',
                  assignedUserId: request.user.userId ?? null,
                },
                select: { id: true },
              });
              dealId = deal.id;
            }
          }
          const items = readQuoteItems(body.items ?? []);
          const discountPercent = body.discountPercent ?? 0;
          const created = await createWithNumber({
            tenantId,
            dealId,
            items: items as unknown as Prisma.InputJsonValue,
            discountPercent,
            total: BigInt(quoteTotal(items, discountPercent)),
            notes: body.notes?.trim() ?? '',
            validUntil: validUntilFrom(body.validDays ?? DEFAULT_VALID_DAYS),
            createdByUserId: request.user.userId ?? null,
          });
          return reply.code(201).send(serialize(created));
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    app.patch<{ Params: { id: string }; Body: EditableBody }>(
      '/quotes/:id',
      {
        schema: {
          params: { type: 'object', required: ['id'], properties: { id: uuid } },
          body: { type: 'object', additionalProperties: false, properties: editableProps },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const row = await findQuote(tenantId, request.params.id);
        if (!row) return reply.code(404).send({ error: 'quote_not_found' });
        if (row.status !== 'draft') {
          return reply.code(409).send({
            error: 'quote_not_editable',
            message: 'Un presupuesto enviado no se cambia: duplicalo y mandá la versión nueva.',
          });
        }
        const items = request.body.items ? readQuoteItems(request.body.items) : readQuoteItems(row.items);
        const discountPercent = request.body.discountPercent ?? row.discountPercent;
        const updated = await prisma.quote.update({
          where: { id: row.id },
          data: {
            items: items as unknown as Prisma.InputJsonValue,
            discountPercent,
            total: BigInt(quoteTotal(items, discountPercent)),
            ...(request.body.notes !== undefined ? { notes: request.body.notes.trim() } : {}),
            ...(request.body.validDays ? { validUntil: validUntilFrom(request.body.validDays) } : {}),
          },
          include: quoteInclude,
        });
        return serialize(updated);
      },
    );

    app.delete<{ Params: { id: string } }>(
      '/quotes/:id',
      { schema: { params: { type: 'object', required: ['id'], properties: { id: uuid } } } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const row = await findQuote(tenantId, request.params.id);
        if (!row) return reply.code(404).send({ error: 'quote_not_found' });
        if (row.status !== 'draft') {
          return reply.code(409).send({ error: 'quote_not_editable', message: 'Solo se borran borradores.' });
        }
        await prisma.quote.delete({ where: { id: row.id } });
        return reply.code(204).send();
      },
    );

    /**
     * Marca el presupuesto como enviado (el texto lo manda el panel por el chat, o se copia el
     * link). La oportunidad pasa a "Propuesta" con el valor del presupuesto y se agenda el
     * seguimiento.
     */
    app.post<{ Params: { id: string }; Body: { via: 'chat' | 'link' | 'otro'; followUpDays?: number } }>(
      '/quotes/:id/sent',
      {
        schema: {
          params: { type: 'object', required: ['id'], properties: { id: uuid } },
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['via'],
            properties: {
              via: { type: 'string', enum: ['chat', 'link', 'otro'] },
              followUpDays: { type: 'integer', minimum: 0, maximum: 60 },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const row = await findQuote(tenantId, request.params.id);
        if (!row) return reply.code(404).send({ error: 'quote_not_found' });
        if (row.status === 'accepted' || row.status === 'rejected') {
          return reply.code(409).send({ error: 'quote_closed', message: 'Este presupuesto ya tiene respuesta.' });
        }
        if (readQuoteItems(row.items).length === 0) {
          return reply.code(400).send({ error: 'quote_empty', message: 'Agregá al menos un ítem antes de enviarlo.' });
        }
        const now = new Date();
        const firstTime = row.status === 'draft';
        const deal = await prisma.deal.findUniqueOrThrow({
          where: { id: row.deal.id },
          select: { stage: true, assignedUserId: true },
        });
        await prisma.$transaction(async (tx) => {
          await tx.quote.update({
            where: { id: row.id },
            data: { status: 'sent', sentAt: row.sentAt ?? now, sentVia: request.body.via },
          });
          await tx.deal.update({
            where: { id: row.deal.id },
            data: {
              value: row.total,
              ...(deal.stage === 'new' || deal.stage === 'qualifying' ? { stage: 'proposal' } : {}),
            },
          });
          const days = request.body.followUpDays ?? DEFAULT_FOLLOW_UP_DAYS;
          if (firstTime && days > 0) {
            await tx.followUpTask.create({
              data: {
                tenantId,
                dealId: row.deal.id,
                conversationId: row.deal.conversationId,
                assignedUserId: deal.assignedUserId ?? request.user.userId ?? null,
                title: followUpTitle(row.number),
                dueAt: followUpDate(days, now),
              },
            });
          }
        });
        if (firstTime) {
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId ?? null,
            action: 'quote.sent',
            entityType: 'deal',
            entityId: row.deal.id,
            metadata: { number: row.number, total: Number(row.total), via: request.body.via },
          });
        }
        const updated = await findQuote(tenantId, row.id);
        return serialize(updated!);
      },
    );

    app.post<{ Params: { id: string } }>(
      '/quotes/:id/accept',
      { schema: { params: { type: 'object', required: ['id'], properties: { id: uuid } } } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const row = await findQuote(tenantId, request.params.id);
        if (!row) return reply.code(404).send({ error: 'quote_not_found' });
        if (row.status === 'draft') {
          return reply.code(409).send({ error: 'quote_not_sent', message: 'Primero mandá el presupuesto.' });
        }
        await markAccepted(row, 'equipo', request.user.userId ?? null);
        return serialize((await findQuote(tenantId, row.id))!);
      },
    );

    app.post<{ Params: { id: string }; Body: { reason?: string } | undefined }>(
      '/quotes/:id/reject',
      {
        schema: {
          params: { type: 'object', required: ['id'], properties: { id: uuid } },
          body: {
            type: ['object', 'null'],
            additionalProperties: false,
            properties: { reason: { type: 'string', maxLength: 300 } },
          },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const row = await findQuote(tenantId, request.params.id);
        if (!row) return reply.code(404).send({ error: 'quote_not_found' });
        if (row.status === 'draft') {
          return reply.code(409).send({ error: 'quote_not_sent', message: 'Un borrador no se rechaza: borralo.' });
        }
        // La oportunidad sigue abierta: puede venir otra versión. Si era la ganada, se reabre.
        await prisma.$transaction([
          prisma.quote.update({
            where: { id: row.id },
            data: {
              status: 'rejected',
              respondedAt: new Date(),
              respondedBy: 'equipo',
              rejectReason: request.body?.reason?.trim() || null,
            },
          }),
          ...(row.status === 'accepted'
            ? [prisma.deal.update({ where: { id: row.deal.id }, data: { stage: 'negotiation', closedAt: null } })]
            : []),
        ]);
        await closeFollowUps(tenantId, row.deal.id, row.number);
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId ?? null,
          action: 'quote.rejected',
          entityType: 'deal',
          entityId: row.deal.id,
          metadata: { number: row.number, reason: request.body?.reason ?? null },
        });
        return serialize((await findQuote(tenantId, row.id))!);
      },
    );

    /** Otra versión: mismo contenido, número nuevo, como borrador. */
    app.post<{ Params: { id: string } }>(
      '/quotes/:id/duplicate',
      { schema: { params: { type: 'object', required: ['id'], properties: { id: uuid } } } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const row = await findQuote(tenantId, request.params.id);
        if (!row) return reply.code(404).send({ error: 'quote_not_found' });
        const items = readQuoteItems(row.items);
        const created = await createWithNumber({
          tenantId,
          dealId: row.deal.id,
          items: items as unknown as Prisma.InputJsonValue,
          discountPercent: row.discountPercent,
          total: BigInt(quoteTotal(items, row.discountPercent)),
          notes: row.notes,
          validUntil: validUntilFrom(DEFAULT_VALID_DAYS),
          createdByUserId: request.user.userId ?? null,
        });
        return reply.code(201).send(serialize(created));
      },
    );
  });
}
