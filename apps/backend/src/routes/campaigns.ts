import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { requireTenantAdmin } from '../lib/tenant-admin';
import { prisma } from '../db/prisma';
import { requireProduct } from '../platform/products';
import { isQueueUnavailable } from '../queues/email';
import { enqueueCampaignSend } from '../queues/campaign';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

/** Mismo criterio que el registro de usuarios en routes/auth.ts. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MAX_RECIPIENTS_PER_REQUEST = 500;

const UNSUBSCRIBE_HTML = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Baja confirmada</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #f3f5f8; color: #142033; }
    main { max-width: 32rem; margin: 4rem auto; padding: 2rem; background: #fff; border: 1px solid #e1e6ef; border-radius: 14px; }
    h1 { margin: 0 0 0.75rem; font-size: 1.6rem; }
    p { margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <main>
    <h1>Listo</h1>
    <p>No vas a recibir más emails de esta empresa.</p>
  </main>
</body>
</html>
`;

interface CreateCampaignBody {
  name: string;
  subject: string;
  bodyTemplate: string;
}

interface RecipientInput {
  email: string;
  name?: string;
}

interface RecipientsBody {
  recipients: RecipientInput[];
}

interface FromContactsBody {
  tagId?: string;
  contactIds?: string[];
}

interface CampaignParams {
  id: string;
}

interface RecipientParams extends CampaignParams {
  recipientId: string;
}

interface UnsubscribeParams {
  token: string;
}

type RecipientCounts = {
  pending: number;
  sent: number;
  failed: number;
  unsubscribed: number;
};

const createBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'subject', 'bodyTemplate'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 120 },
    subject: { type: 'string', minLength: 1, maxLength: 200 },
    bodyTemplate: { type: 'string', minLength: 1, maxLength: 20000 },
  },
} as const;

const recipientsBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['recipients'],
  properties: {
    recipients: {
      type: 'array',
      maxItems: MAX_RECIPIENTS_PER_REQUEST,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['email'],
        properties: {
          email: { type: 'string', minLength: 1, maxLength: 320 },
          name: { type: 'string', maxLength: 200 },
        },
      },
    },
  },
} as const;

const fromContactsBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tagId: { type: 'string', pattern: UUID_PATTERN },
    contactIds: {
      type: 'array',
      maxItems: 2000,
      items: { type: 'string', pattern: UUID_PATTERN },
    },
  },
} as const;

const idParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

const recipientParamsSchema = {
  type: 'object',
  required: ['id', 'recipientId'],
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
    recipientId: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

function emptyCounts(): RecipientCounts {
  return { pending: 0, sent: 0, failed: 0, unsubscribed: 0 };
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
  if (isQueueUnavailable(error)) {
    void reply.code(503).send({
      error: 'queue_unavailable',
      message: 'No se pudo encolar el envío. Probá de nuevo en unos segundos.',
    });
    return true;
  }
  return false;
}

function cleanSingleLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

async function countsByCampaign(tenantId: string, campaignIds: string[]): Promise<Map<string, RecipientCounts>> {
  const grouped = new Map<string, RecipientCounts>();
  for (const id of campaignIds) {
    grouped.set(id, emptyCounts());
  }
  if (campaignIds.length === 0) {
    return grouped;
  }

  const groups = await prisma.campaignRecipient.groupBy({
    by: ['campaignId', 'status'],
    where: { tenantId, campaignId: { in: campaignIds } },
    _count: { _all: true },
  });
  for (const group of groups) {
    const counts = grouped.get(group.campaignId) ?? emptyCounts();
    counts[group.status] = group._count._all;
    grouped.set(group.campaignId, counts);
  }
  return grouped;
}

function readTenantId(tenantId: string | undefined, reply: FastifyReply): string | null {
  if (!tenantId) {
    void reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  return tenantId;
}

async function sendUnsubscribePage(reply: FastifyReply): Promise<void> {
  await reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(UNSUBSCRIBE_HTML);
}

export async function registerCampaignRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (scoped) => {
    scoped.addHook('preHandler', requireProduct('crm'));

    scoped.post<{ Body: CreateCampaignBody }>(
      '/campaigns',
      { schema: { body: createBodySchema } },
      async (request, reply) => {
        const tenantId = readTenantId(request.tenantId, reply);
        if (!tenantId) {
          return;
        }
        const name = request.body.name.trim();
        const subject = cleanSingleLine(request.body.subject);
        const bodyTemplate = request.body.bodyTemplate.trim();
        if (!name || !subject || !bodyTemplate) {
          return reply.code(400).send({ error: 'invalid_body', message: 'Nombre, asunto y cuerpo son obligatorios.' });
        }

        try {
          const created = await prisma.campaign.create({
            data: { tenantId, name, subject, bodyTemplate },
          });
          return reply.code(201).send({
            id: created.id,
            name: created.name,
            subject: created.subject,
            bodyTemplate: created.bodyTemplate,
            status: created.status,
            createdAt: created.createdAt,
            counts: emptyCounts(),
          });
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.get('/campaigns', async (request, reply) => {
      const tenantId = readTenantId(request.tenantId, reply);
      if (!tenantId) {
        return;
      }

      try {
        const campaigns = await prisma.campaign.findMany({
          where: { tenantId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        const counts = await countsByCampaign(
          tenantId,
          campaigns.map((campaign) => campaign.id),
        );
        return campaigns.map((campaign) => ({
          id: campaign.id,
          name: campaign.name,
          subject: campaign.subject,
          status: campaign.status,
          createdAt: campaign.createdAt,
          counts: counts.get(campaign.id) ?? emptyCounts(),
        }));
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    });

    scoped.get<{ Params: CampaignParams }>(
      '/campaigns/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = readTenantId(request.tenantId, reply);
        if (!tenantId) {
          return;
        }

        try {
          const campaign = await prisma.campaign.findFirst({
            where: { id: request.params.id, tenantId },
          });
          if (!campaign) {
            return reply.code(404).send({ error: 'campaign_not_found', message: 'No encontramos esa campaña.' });
          }
          const recipients = await prisma.campaignRecipient.findMany({
            where: { campaignId: campaign.id, tenantId },
            orderBy: { email: 'asc' },
            select: {
              id: true,
              email: true,
              name: true,
              status: true,
              sentAt: true,
              error: true,
            },
          });
          const counts = emptyCounts();
          for (const recipient of recipients) {
            counts[recipient.status] += 1;
          }
          return {
            id: campaign.id,
            name: campaign.name,
            subject: campaign.subject,
            bodyTemplate: campaign.bodyTemplate,
            status: campaign.status,
            createdAt: campaign.createdAt,
            counts,
            recipients,
          };
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.post<{ Params: CampaignParams; Body: RecipientsBody }>(
      '/campaigns/:id/recipients',
      { schema: { params: idParamsSchema, body: recipientsBodySchema } },
      async (request, reply) => {
        const tenantId = readTenantId(request.tenantId, reply);
        if (!tenantId) {
          return;
        }

        try {
          const campaign = await prisma.campaign.findFirst({
            where: { id: request.params.id, tenantId },
            select: { id: true, status: true },
          });
          if (!campaign) {
            return reply.code(404).send({ error: 'campaign_not_found', message: 'No encontramos esa campaña.' });
          }
          if (campaign.status !== 'draft') {
            return reply.code(409).send({
              error: 'campaign_not_draft',
              message: 'Solo se pueden agregar destinatarios a una campaña en borrador.',
            });
          }

          const seen = new Set<string>();
          let ignored = 0;
          const unique: Array<{ email: string; name: string | null }> = [];
          for (const row of request.body.recipients) {
            const email = row.email.trim().toLowerCase();
            if (!EMAIL_PATTERN.test(email) || email.length > 320) {
              ignored += 1;
              continue;
            }
            if (seen.has(email)) {
              ignored += 1;
              continue;
            }
            seen.add(email);
            const name = row.name?.replace(/[\r\n]+/g, ' ').trim() ?? '';
            unique.push({ email, name: name || null });
          }

          const suppressedRows =
            unique.length === 0
              ? []
              : await prisma.emailSuppression.findMany({
                  where: { tenantId, email: { in: unique.map((row) => row.email) } },
                  select: { email: true },
                });
          const suppressed = new Set(suppressedRows.map((row) => row.email));

          let added = 0;
          for (const row of unique) {
            if (suppressed.has(row.email)) {
              ignored += 1;
              continue;
            }
            try {
              await prisma.campaignRecipient.create({
                data: {
                  campaignId: campaign.id,
                  tenantId,
                  email: row.email,
                  name: row.name,
                },
              });
              added += 1;
            } catch (error) {
              if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                ignored += 1;
                continue;
              }
              throw error;
            }
          }

          return { added, ignored };
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.post<{ Params: CampaignParams; Body: FromContactsBody }>(
      '/campaigns/:id/recipients/from-contacts',
      { schema: { params: idParamsSchema, body: fromContactsBodySchema } },
      async (request, reply) => {
        const tenantId = readTenantId(request.tenantId, reply);
        if (!tenantId) {
          return;
        }

        const tagId = request.body.tagId;
        const contactIds = request.body.contactIds
          ? [...new Set(request.body.contactIds)]
          : undefined;
        if (!tagId && (!contactIds || contactIds.length === 0)) {
          return reply.code(400).send({
            error: 'invalid_body',
            message: 'Indicá una etiqueta o al menos un contacto.',
          });
        }

        try {
          const campaign = await prisma.campaign.findFirst({
            where: { id: request.params.id, tenantId },
            select: { id: true, status: true },
          });
          if (!campaign) {
            return reply.code(404).send({ error: 'campaign_not_found', message: 'No encontramos esa campaña.' });
          }
          if (campaign.status !== 'draft') {
            return reply.code(409).send({
              error: 'campaign_not_draft',
              message: 'Solo se pueden agregar destinatarios a una campaña en borrador.',
            });
          }

          const contacts = await prisma.contact.findMany({
            where: {
              tenantId,
              email: { not: null },
              ...(contactIds ? { id: { in: contactIds } } : {}),
              ...(tagId ? { tags: { some: { id: tagId } } } : {}),
            },
            select: { id: true, email: true, name: true },
            take: 5000,
          });

          const unique: Array<{ email: string; name: string | null }> = [];
          const seen = new Set<string>();
          let skipped = 0;
          for (const contact of contacts) {
            const email = contact.email?.trim().toLowerCase() ?? '';
            if (!EMAIL_PATTERN.test(email) || email.length > 320) {
              skipped += 1;
              continue;
            }
            if (seen.has(email)) {
              skipped += 1;
              continue;
            }
            seen.add(email);
            const name = contact.name.replace(/[\r\n]+/g, ' ').trim();
            unique.push({ email, name: name || null });
          }

          const suppressedRows =
            unique.length === 0
              ? []
              : await prisma.emailSuppression.findMany({
                  where: { tenantId, email: { in: unique.map((row) => row.email) } },
                  select: { email: true },
                });
          const suppressed = new Set(suppressedRows.map((row) => row.email));

          let added = 0;
          for (const row of unique) {
            if (suppressed.has(row.email)) {
              skipped += 1;
              continue;
            }
            try {
              await prisma.campaignRecipient.create({
                data: {
                  campaignId: campaign.id,
                  tenantId,
                  email: row.email,
                  name: row.name,
                },
              });
              added += 1;
            } catch (error) {
              if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                skipped += 1;
                continue;
              }
              throw error;
            }
          }

          return { added, skipped };
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.delete<{ Params: RecipientParams }>(
      '/campaigns/:id/recipients/:recipientId',
      { schema: { params: recipientParamsSchema } },
      async (request, reply) => {
        const tenantId = readTenantId(request.tenantId, reply);
        if (!tenantId) {
          return;
        }

        try {
          const campaign = await prisma.campaign.findFirst({
            where: { id: request.params.id, tenantId },
            select: { id: true, status: true },
          });
          if (!campaign) {
            return reply.code(404).send({ error: 'campaign_not_found', message: 'No encontramos esa campaña.' });
          }
          if (campaign.status !== 'draft') {
            return reply.code(409).send({
              error: 'campaign_not_draft',
              message: 'Solo se pueden quitar destinatarios de una campaña en borrador.',
            });
          }

          const recipient = await prisma.campaignRecipient.findFirst({
            where: { id: request.params.recipientId, campaignId: campaign.id, tenantId },
            select: { id: true, status: true },
          });
          if (!recipient) {
            return reply.code(404).send({ error: 'recipient_not_found', message: 'No encontramos ese destinatario.' });
          }
          if (recipient.status !== 'pending') {
            return reply.code(409).send({
              error: 'recipient_not_pending',
              message: 'Solo se puede quitar un destinatario que todavía está pendiente.',
            });
          }

          await prisma.campaignRecipient.delete({ where: { id: recipient.id } });
          return { ok: true };
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );

    scoped.post<{ Params: CampaignParams }>(
      '/campaigns/:id/send',
      { preHandler: requireTenantAdmin, schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = readTenantId(request.tenantId, reply);
        if (!tenantId) {
          return;
        }

        try {
          const campaign = await prisma.campaign.findFirst({
            where: { id: request.params.id, tenantId },
          });
          if (!campaign) {
            return reply.code(404).send({ error: 'campaign_not_found', message: 'No encontramos esa campaña.' });
          }
          if (campaign.status !== 'draft') {
            return reply.code(409).send({
              error: 'campaign_not_draft',
              message: 'Esta campaña ya no está en borrador.',
            });
          }

          const pending = await prisma.campaignRecipient.count({
            where: { campaignId: campaign.id, tenantId, status: 'pending' },
          });
          if (pending === 0) {
            return reply.code(409).send({
              error: 'no_pending_recipients',
              message: 'Agregá al menos un destinatario pendiente antes de enviar.',
            });
          }

          const channel = await prisma.channel.findFirst({
            where: { tenantId, type: 'email', status: 'connected' },
            select: { id: true },
          });
          if (!channel) {
            return reply.code(409).send({
              error: 'email_not_connected',
              message: 'El canal de Email no está conectado.',
            });
          }

          const updated = await prisma.campaign.updateMany({
            where: { id: campaign.id, tenantId, status: 'draft' },
            data: { status: 'sending' },
          });
          if (updated.count === 0) {
            return reply.code(409).send({
              error: 'campaign_not_draft',
              message: 'Esta campaña ya no está en borrador.',
            });
          }

          try {
            await enqueueCampaignSend({ tenantId, campaignId: campaign.id });
          } catch (error) {
            await prisma.campaign.updateMany({
              where: { id: campaign.id, tenantId, status: 'sending' },
              data: { status: 'draft' },
            });
            if (sendDataError(error, reply)) {
              return;
            }
            throw error;
          }

          const counts = await countsByCampaign(tenantId, [campaign.id]);
          return {
            id: campaign.id,
            name: campaign.name,
            subject: campaign.subject,
            status: 'sending' as const,
            createdAt: campaign.createdAt,
            counts: counts.get(campaign.id) ?? emptyCounts(),
          };
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );
  });

  app.get<{ Params: UnsubscribeParams }>('/unsubscribe/:token', async (request, reply) => {
    const token = request.params.token.trim();
    if (!token || token.length > 80) {
      return sendUnsubscribePage(reply);
    }

    try {
      const recipient = await prisma.campaignRecipient.findUnique({
        where: { unsubscribeToken: token },
      });
      if (recipient) {
        await prisma.$transaction([
          prisma.campaignRecipient.update({
            where: { id: recipient.id },
            data: { status: 'unsubscribed' },
          }),
          prisma.emailSuppression.upsert({
            where: { tenantId_email: { tenantId: recipient.tenantId, email: recipient.email } },
            create: { tenantId: recipient.tenantId, email: recipient.email },
            update: {},
          }),
        ]);
      }
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }

    return sendUnsubscribePage(reply);
  });
}
