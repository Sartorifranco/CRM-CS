import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { buildContactHistory, personContactIds, personRootId } from '../lib/contact-history';
import { recordAudit } from '../lib/audit-log';
import { hasProductAccess, requireProduct } from '../platform/products';

const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { type: 'object', required: ['id'], properties: { id: uuid } } as const;

export async function registerContactLinkRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

    /** Todo lo que pasó con la persona, por cualquiera de sus canales. */
    app.get<{ Params: { id: string } }>('/contacts/:id/history', { schema: { params: idParams } }, async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
      const root = await personRootId(tenantId, request.params.id);
      if (!root) return reply.code(404).send({ error: 'contact_not_found' });
      return buildContactHistory(tenantId, root, await hasProductAccess(tenantId, 'ecommerce'));
    });

    /** Otros contactos que parecen la misma persona (mismo teléfono o email) y no están agrupados. */
    app.get<{ Params: { id: string } }>('/contacts/:id/duplicates', { schema: { params: idParams } }, async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
      const root = await personRootId(tenantId, request.params.id);
      if (!root) return reply.code(404).send({ error: 'contact_not_found' });
      const ids = await personContactIds(tenantId, root);
      const people = await prisma.contact.findMany({
        where: { tenantId, id: { in: ids } },
        select: { phone: true, email: true },
      });
      const phones = [...new Set(people.map((row) => row.phone).filter((value): value is string => Boolean(value)))];
      const emails = [...new Set(people.map((row) => row.email).filter((value): value is string => Boolean(value)))];
      if (phones.length === 0 && emails.length === 0) return [];
      const rows = await prisma.contact.findMany({
        where: {
          tenantId,
          id: { notIn: ids },
          OR: [...(phones.length ? [{ phone: { in: phones } }] : []), ...(emails.length ? [{ email: { in: emails } }] : [])],
        },
        take: 10,
        select: { id: true, name: true, phone: true, email: true, primaryContactId: true, channel: { select: { type: true, name: true } } },
      });
      return rows
        .filter((row) => row.primaryContactId !== root)
        .map((row) => ({
          id: row.id,
          name: row.name,
          phone: row.phone,
          email: row.email,
          channelType: row.channel?.type ?? null,
          channelName: row.channel?.name ?? '',
        }));
    });

    /** Agrupa a `contactId` (y a todos los suyos) dentro de la persona de `:id`. */
    app.post<{ Params: { id: string }; Body: { contactId: string } }>(
      '/contacts/:id/link',
      {
        schema: {
          params: idParams,
          body: { type: 'object', additionalProperties: false, required: ['contactId'], properties: { contactId: uuid } },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
        const [root, otherRoot] = await Promise.all([
          personRootId(tenantId, request.params.id),
          personRootId(tenantId, request.body.contactId),
        ]);
        if (!root || !otherRoot) return reply.code(404).send({ error: 'contact_not_found' });
        if (root !== otherRoot) {
          await prisma.contact.updateMany({
            where: { tenantId, OR: [{ id: otherRoot }, { primaryContactId: otherRoot }] },
            data: { primaryContactId: root },
          });
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId ?? null,
            action: 'contact.linked',
            entityType: 'contact',
            entityId: root,
            metadata: { linkedContactId: otherRoot },
          });
        }
        return { primaryContactId: root, contactIds: await personContactIds(tenantId, root) };
      },
    );

    /** Separa este contacto de la persona con la que estaba agrupado. */
    app.post<{ Params: { id: string } }>('/contacts/:id/unlink', { schema: { params: idParams } }, async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) return reply.code(401).send({ error: 'unauthorized' });
      const contact = await prisma.contact.findFirst({
        where: { id: request.params.id, tenantId },
        select: { id: true, primaryContactId: true },
      });
      if (!contact) return reply.code(404).send({ error: 'contact_not_found' });
      if (contact.primaryContactId) {
        await prisma.contact.update({ where: { id: contact.id }, data: { primaryContactId: null } });
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId ?? null,
          action: 'contact.unlinked',
          entityType: 'contact',
          entityId: contact.primaryContactId,
          metadata: { unlinkedContactId: contact.id },
        });
      }
      return { ok: true };
    });
  });
}
