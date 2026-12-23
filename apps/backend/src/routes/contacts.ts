import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { normalizeEmail, normalizePhone } from '../lib/contact-identity';
import { hasProductAccess, requireProduct } from '../platform/products';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const CONTACTS_LIST_LIMIT = 500;
const CONTACTS_PAGE_DEFAULT = 50;
const CONTACTS_PAGE_MAX = 200;
const IMPORT_MAX_ROWS = 2000;
const DEFAULT_TAG_COLOR = '#6366f1';

interface ContactParams {
  id: string;
}

interface CreateContactBody {
  name: string;
  phone?: string;
  email?: string;
  notes?: string;
  tagIds?: string[];
}

interface PatchContactBody {
  name?: string;
  phone?: string;
  email?: string;
  notes?: string | null;
}

interface SetTagsBody {
  tagIds: string[];
}

interface ImportRow {
  name: string;
  phone?: string;
  email?: string;
  tags?: string[];
}

interface ImportBody {
  rows: ImportRow[];
}

interface ListQuery {
  q?: string;
  tagId?: string;
  limit?: string;
  cursor?: string;
}

const tagSelect = {
  id: true,
  name: true,
  color: true,
} satisfies Prisma.TagSelect;

const listContactSelect = {
  id: true,
  name: true,
  phone: true,
  email: true,
  externalId: true,
  createdAt: true,
  channel: { select: { type: true } },
  tags: { select: tagSelect, orderBy: { name: 'asc' as const } },
  conversations: {
    select: { lastMessageAt: true },
    orderBy: { lastMessageAt: 'desc' as const },
    take: 1,
  },
} satisfies Prisma.ContactSelect;

type ListContactRow = Prisma.ContactGetPayload<{ select: typeof listContactSelect }>;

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
    name: { type: 'string', minLength: 1, maxLength: 200 },
    phone: { type: 'string', maxLength: 40 },
    email: { type: 'string', maxLength: 320 },
    notes: { type: 'string', maxLength: 10000 },
    tagIds: {
      type: 'array',
      maxItems: 50,
      items: { type: 'string', pattern: UUID_PATTERN },
    },
  },
} as const;

const patchBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 200 },
    phone: { type: 'string', maxLength: 40 },
    email: { type: 'string', maxLength: 320 },
    notes: { type: ['string', 'null'], maxLength: 10000 },
  },
} as const;

const tagsBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['tagIds'],
  properties: {
    tagIds: {
      type: 'array',
      maxItems: 50,
      items: { type: 'string', pattern: UUID_PATTERN },
    },
  },
} as const;

const importBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['rows'],
  properties: {
    rows: {
      type: 'array',
      maxItems: IMPORT_MAX_ROWS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          name: { type: 'string', maxLength: 200 },
          phone: { type: 'string', maxLength: 40 },
          email: { type: 'string', maxLength: 320 },
          tags: {
            type: 'array',
            maxItems: 20,
            items: { type: 'string', maxLength: 40 },
          },
        },
      },
    },
  },
} as const;

function serializeListContact(row: ListContactRow) {
  const lastMessageAt = row.conversations[0]?.lastMessageAt ?? null;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    externalId: row.externalId,
    channelType: row.channel?.type ?? null,
    tags: row.tags,
    lastMessageAt,
    createdAt: row.createdAt,
  };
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

function queryHasParams(query: ListQuery): boolean {
  return (
    query.q !== undefined ||
    query.tagId !== undefined ||
    query.limit !== undefined ||
    query.cursor !== undefined
  );
}

async function findDuplicateContact(
  tenantId: string,
  phone: string | null,
  email: string | null,
  excludeId?: string,
): Promise<{ id: string } | null> {
  if (!phone && !email) {
    return null;
  }
  const or: Prisma.ContactWhereInput[] = [];
  if (phone) {
    or.push({ phone });
  }
  if (email) {
    or.push({ email });
  }
  return prisma.contact.findFirst({
    where: {
      tenantId,
      OR: or,
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  });
}

async function assertTagIdsForTenant(
  tenantId: string,
  tagIds: string[],
): Promise<string | null> {
  if (tagIds.length === 0) {
    return null;
  }
  const unique = [...new Set(tagIds)];
  const count = await prisma.tag.count({
    where: { tenantId, id: { in: unique } },
  });
  if (count !== unique.length) {
    return 'tag_not_found';
  }
  return null;
}

export async function registerContactRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (scoped) => {
    scoped.addHook('preHandler', requireProduct('crm'));

    scoped.get<{ Querystring: ListQuery }>('/contacts', async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        if (!queryHasParams(request.query)) {
          const rows = await prisma.contact.findMany({
            where: { tenantId },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take: CONTACTS_LIST_LIMIT,
            select: listContactSelect,
          });
          return rows.map(serializeListContact);
        }

        const q = request.query.q?.trim() ?? '';
        const tagId = request.query.tagId?.trim() || undefined;
        if (tagId && !new RegExp(UUID_PATTERN).test(tagId)) {
          return reply.code(400).send({ error: 'invalid_id' });
        }

        let limit = CONTACTS_PAGE_DEFAULT;
        if (request.query.limit !== undefined) {
          const parsed = Number.parseInt(request.query.limit, 10);
          if (!Number.isFinite(parsed) || parsed < 1) {
            return reply.code(400).send({ error: 'invalid_limit' });
          }
          limit = Math.min(parsed, CONTACTS_PAGE_MAX);
        }

        const cursorId = request.query.cursor?.trim() || undefined;
        if (cursorId && !new RegExp(UUID_PATTERN).test(cursorId)) {
          return reply.code(400).send({ error: 'invalid_id' });
        }

        // Los contactos agrupados con otro (la misma persona por otro canal) se ven en la ficha
        // del principal, no como filas sueltas.
        const filters: Prisma.ContactWhereInput[] = [{ tenantId, primaryContactId: null }];
        if (q) {
          filters.push({
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { email: { contains: q, mode: 'insensitive' } },
              { phone: { contains: q, mode: 'insensitive' } },
              { externalId: { contains: q, mode: 'insensitive' } },
            ],
          });
        }
        if (tagId) {
          filters.push({ tags: { some: { id: tagId } } });
        }
        if (cursorId) {
          const cursorRow = await prisma.contact.findFirst({
            where: { id: cursorId, tenantId },
            select: { id: true, name: true },
          });
          if (!cursorRow) {
            return reply.code(400).send({ error: 'invalid_cursor' });
          }
          filters.push({
            OR: [
              { name: { gt: cursorRow.name } },
              { name: cursorRow.name, id: { gt: cursorRow.id } },
            ],
          });
        }

        const rows = await prisma.contact.findMany({
          where: { AND: filters },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          take: limit + 1,
          select: listContactSelect,
        });
        const page = rows.slice(0, limit);
        const nextCursor = rows.length > limit ? page[page.length - 1]?.id ?? null : null;
        return {
          items: page.map(serializeListContact),
          nextCursor,
        };
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    });

    scoped.post<{ Body: CreateContactBody }>(
      '/contacts',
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

        const phoneRaw = request.body.phone?.trim() ?? '';
        const emailRaw = request.body.email?.trim() ?? '';
        const phone = phoneRaw ? normalizePhone(phoneRaw) : null;
        const email = emailRaw ? normalizeEmail(emailRaw) : null;
        if (phoneRaw && !phone) {
          return reply.code(400).send({ error: 'invalid_phone' });
        }
        if (emailRaw && !email) {
          return reply.code(400).send({ error: 'invalid_email' });
        }
        if (!phone && !email) {
          return reply.code(400).send({ error: 'phone_or_email_required' });
        }

        const tagIds = [...new Set(request.body.tagIds ?? [])];
        try {
          const tagError = await assertTagIdsForTenant(tenantId, tagIds);
          if (tagError) {
            return reply.code(404).send({ error: tagError });
          }

          const duplicate = await findDuplicateContact(tenantId, phone, email);
          if (duplicate) {
            return reply.code(409).send({ error: 'contact_exists', contactId: duplicate.id });
          }

          const created = await prisma.contact.create({
            data: {
              tenantId,
              name,
              phone,
              email,
              notes: request.body.notes?.trim() || null,
              ...(tagIds.length > 0
                ? { tags: { connect: tagIds.map((id) => ({ id })) } }
                : {}),
            },
            select: listContactSelect,
          });

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'contact.created',
            entityType: 'contact',
            entityId: created.id,
            metadata: { name, phone, email },
          });

          return reply.code(201).send(serializeListContact(created));
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.get<{ Params: ContactParams }>(
      '/contacts/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        try {
          const contact = await prisma.contact.findFirst({
            where: { id: request.params.id, tenantId },
            select: {
              id: true,
              name: true,
              phone: true,
              email: true,
              notes: true,
              externalId: true,
              createdAt: true,
              updatedAt: true,
              channel: { select: { type: true } },
              primaryContact: { select: { id: true, name: true } },
              linkedContacts: {
                orderBy: { createdAt: 'asc' },
                select: { id: true, name: true, channel: { select: { type: true, name: true } } },
              },
              tags: { select: tagSelect, orderBy: { name: 'asc' } },
              conversations: {
                orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
                take: 20,
                select: {
                  id: true,
                  status: true,
                  lastMessageAt: true,
                  channel: { select: { type: true } },
                },
              },
              deals: {
                orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
                take: 50,
                select: {
                  id: true,
                  title: true,
                  stage: true,
                  value: true,
                },
              },
              appointments: {
                orderBy: [{ scheduledAt: 'desc' }, { id: 'desc' }],
                take: 40,
                select: {
                  id: true,
                  scheduledAt: true,
                  status: true,
                  title: true,
                },
              },
            },
          });
          if (!contact) {
            return reply.code(404).send({ error: 'contact_not_found' });
          }

          const conversationIds = contact.conversations.map((row) => row.id);
          const dealIds = contact.deals.map((row) => row.id);

          const ecommerceActive = await hasProductAccess(tenantId, 'ecommerce');
          const [orders, tasks] = await Promise.all([
            ecommerceActive
              ? prisma.order.findMany({
                  where: { tenantId, contactId: contact.id },
                  orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                  take: 40,
                  select: {
                    id: true,
                    number: true,
                    status: true,
                    total: true,
                    currency: true,
                    createdAt: true,
                  },
                })
              : Promise.resolve([]),
            conversationIds.length === 0 && dealIds.length === 0
              ? Promise.resolve([])
              : prisma.followUpTask.findMany({
                  where: {
                    tenantId,
                    status: 'pending',
                    OR: [
                      ...(conversationIds.length > 0
                        ? [{ conversationId: { in: conversationIds } }]
                        : []),
                      ...(dealIds.length > 0 ? [{ dealId: { in: dealIds } }] : []),
                    ],
                  },
                  orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
                  take: 50,
                  select: {
                    id: true,
                    title: true,
                    dueAt: true,
                    status: true,
                    conversationId: true,
                    dealId: true,
                  },
                }),
          ]);

          return {
            id: contact.id,
            name: contact.name,
            phone: contact.phone,
            email: contact.email,
            notes: contact.notes,
            externalId: contact.externalId,
            channelType: contact.channel?.type ?? null,
            primaryContact: contact.primaryContact,
            linkedContacts: contact.linkedContacts.map((row) => ({
              id: row.id,
              name: row.name,
              channelType: row.channel?.type ?? null,
              channelName: row.channel?.name ?? '',
            })),
            createdAt: contact.createdAt,
            updatedAt: contact.updatedAt,
            tags: contact.tags,
            conversations: contact.conversations.map((row) => ({
              id: row.id,
              channelType: row.channel.type,
              status: row.status,
              lastMessageAt: row.lastMessageAt,
            })),
            deals: contact.deals.map((deal) => ({ ...deal, value: Number(deal.value) })),
            appointments: contact.appointments,
            orders: orders.map((row) => ({
              ...row,
              total: row.total.toString(),
            })),
            tasks,
          };
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.patch<{ Params: ContactParams; Body: PatchContactBody }>(
      '/contacts/:id',
      { schema: { params: idParamsSchema, body: patchBodySchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        const body = request.body;
        if (
          body.name === undefined &&
          body.phone === undefined &&
          body.email === undefined &&
          body.notes === undefined
        ) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        try {
          const existing = await prisma.contact.findFirst({
            where: { id: request.params.id, tenantId },
            select: { id: true, phone: true, email: true },
          });
          if (!existing) {
            return reply.code(404).send({ error: 'contact_not_found' });
          }

          const data: Prisma.ContactUpdateInput = {};
          if (body.name !== undefined) {
            const name = body.name.trim();
            if (!name) {
              return reply.code(400).send({ error: 'invalid_body' });
            }
            data.name = name;
          }

          let nextPhone = existing.phone;
          let nextEmail = existing.email;

          if (body.phone !== undefined) {
            const raw = body.phone.trim();
            if (!raw) {
              nextPhone = null;
              data.phone = null;
            } else {
              const phone = normalizePhone(raw);
              if (!phone) {
                return reply.code(400).send({ error: 'invalid_phone' });
              }
              nextPhone = phone;
              data.phone = phone;
            }
          }

          if (body.email !== undefined) {
            const raw = body.email.trim();
            if (!raw) {
              nextEmail = null;
              data.email = null;
            } else {
              const email = normalizeEmail(raw);
              if (!email) {
                return reply.code(400).send({ error: 'invalid_email' });
              }
              nextEmail = email;
              data.email = email;
            }
          }

          if (body.notes !== undefined) {
            data.notes = body.notes === null ? null : body.notes.trim() || null;
          }

          if (!nextPhone && !nextEmail) {
            return reply.code(400).send({ error: 'phone_or_email_required' });
          }

          const duplicate = await findDuplicateContact(
            tenantId,
            nextPhone,
            nextEmail,
            existing.id,
          );
          if (duplicate) {
            return reply.code(409).send({ error: 'contact_exists', contactId: duplicate.id });
          }

          const updated = await prisma.contact.update({
            where: { id: existing.id },
            data,
            select: listContactSelect,
          });

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'contact.updated',
            entityType: 'contact',
            entityId: updated.id,
            metadata: { fields: Object.keys(body) },
          });

          return serializeListContact(updated);
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.put<{ Params: ContactParams; Body: SetTagsBody }>(
      '/contacts/:id/tags',
      { schema: { params: idParamsSchema, body: tagsBodySchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        const tagIds = [...new Set(request.body.tagIds)];
        try {
          const existing = await prisma.contact.findFirst({
            where: { id: request.params.id, tenantId },
            select: { id: true },
          });
          if (!existing) {
            return reply.code(404).send({ error: 'contact_not_found' });
          }

          const tagError = await assertTagIdsForTenant(tenantId, tagIds);
          if (tagError) {
            return reply.code(404).send({ error: tagError });
          }

          const updated = await prisma.contact.update({
            where: { id: existing.id },
            data: {
              tags: { set: tagIds.map((id) => ({ id })) },
            },
            select: listContactSelect,
          });

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'contact.tags_set',
            entityType: 'contact',
            entityId: updated.id,
            metadata: { tagIds },
          });

          return serializeListContact(updated);
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.delete<{ Params: ContactParams }>(
      '/contacts/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        try {
          const caller = await prisma.user.findFirst({
            where: { id: request.user.userId, tenantId },
            select: { role: true },
          });
          if (!caller || caller.role !== 'admin') {
            return reply.code(403).send({ error: 'forbidden' });
          }

          const existing = await prisma.contact.findFirst({
            where: { id: request.params.id, tenantId },
            select: {
              id: true,
              _count: { select: { conversations: true, orders: true, deals: true, appointments: true } },
            },
          });
          if (!existing) {
            return reply.code(404).send({ error: 'contact_not_found' });
          }
          if (
            existing._count.conversations > 0 ||
            existing._count.orders > 0 ||
            existing._count.deals > 0 ||
            existing._count.appointments > 0
          ) {
            return reply.code(409).send({ error: 'contact_has_history' });
          }

          await prisma.contact.delete({ where: { id: existing.id } });

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'contact.deleted',
            entityType: 'contact',
            entityId: existing.id,
            metadata: {},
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

    scoped.post<{ Body: ImportBody }>(
      '/contacts/import',
      { schema: { body: importBodySchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        const rows = request.body.rows;
        let created = 0;
        let updated = 0;
        const errors: Array<{ row: number; error: string }> = [];

        try {
          const tagCache = new Map<string, string>();
          const existingTags = await prisma.tag.findMany({
            where: { tenantId },
            select: { id: true, name: true },
          });
          for (const tag of existingTags) {
            tagCache.set(tag.name.toLowerCase(), tag.id);
          }

          async function ensureTagId(name: string): Promise<string> {
            const key = name.toLowerCase();
            const cached = tagCache.get(key);
            if (cached) {
              return cached;
            }
            const tag = await prisma.tag.create({
              data: { tenantId: tenantId!, name, color: DEFAULT_TAG_COLOR },
              select: { id: true, name: true },
            });
            tagCache.set(tag.name.toLowerCase(), tag.id);
            return tag.id;
          }

          for (let index = 0; index < rows.length; index += 1) {
            const row = rows[index]!;
            const name = row.name?.trim() ?? '';
            if (!name) {
              errors.push({ row: index, error: 'name_required' });
              continue;
            }

            const phoneRaw = row.phone?.trim() ?? '';
            const emailRaw = row.email?.trim() ?? '';
            const phone = phoneRaw ? normalizePhone(phoneRaw) : null;
            const email = emailRaw ? normalizeEmail(emailRaw) : null;
            if (phoneRaw && !phone) {
              errors.push({ row: index, error: 'invalid_phone' });
              continue;
            }
            if (emailRaw && !email) {
              errors.push({ row: index, error: 'invalid_email' });
              continue;
            }
            if (!phone && !email) {
              errors.push({ row: index, error: 'phone_or_email_required' });
              continue;
            }

            const tagNames = (row.tags ?? [])
              .map((tag) => tag.trim())
              .filter(Boolean);
            const tagIds: string[] = [];
            for (const tagName of tagNames) {
              tagIds.push(await ensureTagId(tagName));
            }

            const duplicate = await findDuplicateContact(tenantId, phone, email);
            if (duplicate) {
              const current = await prisma.contact.findFirst({
                where: { id: duplicate.id, tenantId },
                select: {
                  id: true,
                  name: true,
                  tags: { select: { id: true } },
                },
              });
              if (!current) {
                errors.push({ row: index, error: 'contact_missing' });
                continue;
              }
              const mergedTagIds = [
                ...new Set([...current.tags.map((tag) => tag.id), ...tagIds]),
              ];
              await prisma.contact.update({
                where: { id: current.id },
                data: {
                  ...(current.name.trim() ? {} : { name }),
                  ...(tagIds.length > 0
                    ? { tags: { set: mergedTagIds.map((id) => ({ id })) } }
                    : {}),
                },
              });
              updated += 1;
              continue;
            }

            await prisma.contact.create({
              data: {
                tenantId,
                name,
                phone,
                email,
                ...(tagIds.length > 0
                  ? { tags: { connect: tagIds.map((id) => ({ id })) } }
                  : {}),
              },
            });
            created += 1;
          }

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'contact.imported',
            entityType: 'contact',
            entityId: tenantId,
            metadata: { created, updated, errors: errors.length, rows: rows.length },
          });

          return { created, updated, errors };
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
