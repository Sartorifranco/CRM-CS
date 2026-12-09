import { Prisma, type ProductStatus } from '@prisma/client';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { isProductId, productCatalogEntry } from '../platform/products';
import { parseSubscriptionItems } from '../platform/billing-sync';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

interface TenantParams {
  id: string;
}

interface TenantProductParams {
  id: string;
  product: string;
}

interface UpdateProductBody {
  status?: ProductStatus;
  trialEndsAt?: string | null;
  /** Extender la prueba N días desde ahora (o desde trialEndsAt si está en el futuro). */
  extendTrialDays?: number;
  billingExempt?: boolean;
}

const PRODUCT_STATUSES: ProductStatus[] = [
  'trialing',
  'active',
  'past_due',
  'canceled',
  'expired',
  'suspended',
];

const tenantParamsSchema = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

function requireSuperAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.superAdminId) {
    void reply.code(401).send({ error: 'unauthorized' });
    return false;
  }
  return true;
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

async function setSuspended(id: string, suspended: boolean, reply: FastifyReply) {
  try {
    const tenant = await prisma.tenant.update({
      where: { id },
      data: { suspended },
      select: { id: true, suspended: true },
    });
    return tenant;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      return reply.code(404).send({ error: 'tenant_not_found' });
    }
    if (sendDataError(error, reply)) {
      return;
    }
    throw error;
  }
}

export async function registerSuperAdminRoutes(app: FastifyInstance): Promise<void> {
  app.get('/superadmin/tenants', async (request, reply) => {
    if (!requireSuperAdmin(request, reply)) {
      return;
    }

    try {
      // Único lugar del repo que lista tenants sin filtrar por tenantId:
      // el Super Admin administra todas las empresas del sistema a propósito.
      const tenants = await prisma.tenant.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          name: true,
          plan: true,
          suspended: true,
          trialEndsAt: true,
          createdAt: true,
          subscription: { select: { status: true } },
          products: {
            where: { status: { not: 'canceled' } },
            select: { product: true },
          },
          _count: { select: { users: true, conversations: true } },
        },
      });

      return tenants.map((tenant) => ({
        id: tenant.id,
        name: tenant.name,
        plan: tenant.plan,
        suspended: tenant.suspended,
        trialEndsAt: tenant.trialEndsAt,
        createdAt: tenant.createdAt,
        subscriptionStatus: tenant.subscription?.status ?? null,
        products: tenant.products.map((row) => row.product),
        userCount: tenant._count.users,
        conversationCount: tenant._count.conversations,
      }));
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });

  app.get<{ Params: TenantParams }>(
    '/superadmin/tenants/:id',
    { schema: { params: tenantParamsSchema } },
    async (request, reply) => {
      if (!requireSuperAdmin(request, reply)) {
        return;
      }

      try {
        const tenant = await prisma.tenant.findUnique({
          where: { id: request.params.id },
          select: {
            id: true,
            name: true,
            plan: true,
            suspended: true,
            trialEndsAt: true,
            createdAt: true,
            users: {
              orderBy: [{ name: 'asc' }, { email: 'asc' }],
              select: { id: true, name: true, email: true, role: true },
            },
            subscription: true,
            products: {
              orderBy: [{ product: 'asc' }],
              select: {
                product: true,
                status: true,
                plan: true,
                trialEndsAt: true,
                graceEndsAt: true,
                billingExempt: true,
              },
            },
            channels: {
              orderBy: [{ type: 'asc' }, { id: 'asc' }],
              select: { id: true, type: true, status: true },
            },
          },
        });
        if (!tenant) {
          return reply.code(404).send({ error: 'tenant_not_found' });
        }
        const subscription = tenant.subscription
          ? {
              status: tenant.subscription.status,
              mpStatus: tenant.subscription.mpStatus,
              amount: tenant.subscription.amount,
              extraAgents: tenant.subscription.extraAgents,
              items: parseSubscriptionItems(tenant.subscription.items),
              currentPeriodEnd: tenant.subscription.currentPeriodEnd,
              cancelAtPeriodEnd: tenant.subscription.cancelAtPeriodEnd,
              payerEmail: tenant.subscription.payerEmail,
            }
          : null;
        return {
          ...tenant,
          subscription,
          products: tenant.products.map((row) => ({
            product: row.product,
            status: row.status,
            plan: row.plan,
            trialEndsAt: row.trialEndsAt,
            graceEndsAt: row.graceEndsAt,
            billingExempt: row.billingExempt,
          })),
        };
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.put<{ Params: TenantParams }>(
    '/superadmin/tenants/:id/suspend',
    { schema: { params: tenantParamsSchema } },
    async (request, reply) => {
      if (!requireSuperAdmin(request, reply)) {
        return;
      }
      return setSuspended(request.params.id, true, reply);
    },
  );

  app.put<{ Params: TenantParams }>(
    '/superadmin/tenants/:id/unsuspend',
    { schema: { params: tenantParamsSchema } },
    async (request, reply) => {
      if (!requireSuperAdmin(request, reply)) {
        return;
      }
      return setSuspended(request.params.id, false, reply);
    },
  );

  app.put<{ Params: TenantProductParams; Body: UpdateProductBody }>(
    '/superadmin/tenants/:id/products/:product',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id', 'product'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', pattern: UUID_PATTERN },
            product: { type: 'string', enum: ['crm', 'ecommerce', 'tickets'] },
          },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: {
              type: 'string',
              enum: PRODUCT_STATUSES,
            },
            trialEndsAt: { type: ['string', 'null'] },
            extendTrialDays: { type: 'integer', minimum: 1, maximum: 365 },
            billingExempt: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      if (!requireSuperAdmin(request, reply)) {
        return;
      }

      const productParam = request.params.product;
      if (!isProductId(productParam) || !productCatalogEntry(productParam)) {
        return reply.code(404).send({ error: 'product_not_found' });
      }

      const body = request.body;
      if (
        body.status === undefined &&
        body.trialEndsAt === undefined &&
        body.extendTrialDays === undefined &&
        body.billingExempt === undefined
      ) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      let trialEndsAt: Date | null | undefined;
      if (body.trialEndsAt === null) {
        trialEndsAt = null;
      } else if (typeof body.trialEndsAt === 'string') {
        const parsed = new Date(body.trialEndsAt);
        if (Number.isNaN(parsed.getTime())) {
          return reply.code(400).send({ error: 'invalid_body' });
        }
        trialEndsAt = parsed;
      }

      try {
        const tenant = await prisma.tenant.findUnique({
          where: { id: request.params.id },
          select: { id: true },
        });
        if (!tenant) {
          return reply.code(404).send({ error: 'tenant_not_found' });
        }

        const existing = await prisma.tenantProduct.findUnique({
          where: { tenantId_product: { tenantId: tenant.id, product: productParam } },
          select: { trialEndsAt: true, status: true, billingExempt: true },
        });

        if (typeof body.extendTrialDays === 'number') {
          // No degradar un producto pagado (active/past_due) a prueba sin querer.
          if (
            body.status === undefined &&
            existing &&
            !['trialing', 'expired', 'suspended'].includes(existing.status)
          ) {
            return reply.code(409).send({
              error: 'invalid_transition',
              message:
                'Solo se puede extender la prueba de un producto en prueba, vencido o suspendido.',
            });
          }
          const base =
            existing?.trialEndsAt && existing.trialEndsAt.getTime() > Date.now()
              ? existing.trialEndsAt
              : new Date();
          trialEndsAt = new Date(base.getTime() + body.extendTrialDays * 24 * 60 * 60 * 1000);
        }

        const createStatus = body.status ?? existing?.status ?? 'trialing';
        const row = await prisma.tenantProduct.upsert({
          where: {
            tenantId_product: { tenantId: tenant.id, product: productParam },
          },
          create: {
            tenantId: tenant.id,
            product: productParam,
            status: createStatus,
            trialEndsAt: trialEndsAt ?? null,
            billingExempt: body.billingExempt ?? false,
          },
          update: {
            ...(body.status !== undefined ? { status: body.status } : {}),
            ...(trialEndsAt !== undefined ? { trialEndsAt } : {}),
            ...(body.billingExempt !== undefined ? { billingExempt: body.billingExempt } : {}),
            ...(typeof body.extendTrialDays === 'number' && body.status === undefined
              ? { status: 'trialing' as const }
              : {}),
          },
          select: {
            product: true,
            status: true,
            plan: true,
            trialEndsAt: true,
            graceEndsAt: true,
            billingExempt: true,
          },
        });

        await recordAudit({
          tenantId: tenant.id,
          actorUserId: null,
          action: 'superadmin.product_updated',
          entityType: 'tenant_product',
          entityId: productParam,
          metadata: {
            product: productParam,
            status: row.status,
            trialEndsAt: row.trialEndsAt?.toISOString() ?? null,
            billingExempt: row.billingExempt,
            extendTrialDays: body.extendTrialDays ?? null,
            superAdminId: request.superAdminId,
          },
        });

        return {
          product: row.product,
          status: row.status,
          plan: row.plan,
          trialEndsAt: row.trialEndsAt,
          graceEndsAt: row.graceEndsAt,
          billingExempt: row.billingExempt,
        };
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );
}
