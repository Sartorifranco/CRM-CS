import type { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import {
  createPreapproval,
  MercadoPagoError,
  platformMpAccessToken,
  subscriptionBackUrl,
  updatePreapproval,
  type FetchLike,
} from '../lib/mercadopago';
import { isTenantAdmin } from '../lib/tenant-admin';
import {
  parseSubscriptionItems,
  retireDroppedProducts,
  setBillingMpFetch,
  syncSubscription,
  withBillingLock,
} from '../platform/billing-sync';
import {
  catalogForBilling,
  isBillableProduct,
  planDefinition,
  quote,
  QuoteError,
  type QuoteItemInput,
} from '../platform/plans';
import {
  countAiConversationsThisMonth,
  resolveProductLimits,
} from '../platform/usage';

const PENDING_SYNC_STALE_MS = 10_000;

export interface BillingRouteOptions {
  /** `fetch` de Mercado Pago inyectable en tests. */
  mercadoPagoFetch?: FetchLike;
}

interface QuoteBody {
  items: QuoteItemInput[];
  extraAgents?: number;
}

function requireTenant(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const tenantId = request.tenantId;
  if (!tenantId || !request.user?.userId) {
    void reply.code(401).send({ error: 'unauthorized' });
    return undefined;
  }
  return tenantId;
}

function quoteBodySchema() {
  return {
    type: 'object',
    required: ['items'],
    additionalProperties: false,
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['product', 'plan'],
          additionalProperties: false,
          properties: {
            product: { type: 'string', enum: ['crm', 'ecommerce'] },
            plan: { type: 'string', minLength: 1 },
          },
        },
      },
      extraAgents: { type: 'integer', minimum: 0, maximum: 20 },
    },
  } as const;
}

function normalizeItems(items: QuoteItemInput[]): QuoteItemInput[] {
  return items.map((item) => ({
    product: item.product,
    plan: item.plan,
  }));
}

function subscriptionPayload(sub: {
  status: string;
  mpStatus: string | null;
  amount: number;
  items: unknown;
  extraAgents: number;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  initPoint: string | null;
}) {
  return {
    status: sub.status,
    mpStatus: sub.mpStatus,
    amount: sub.amount,
    items: parseSubscriptionItems(sub.items),
    extraAgents: sub.extraAgents,
    currentPeriodEnd: sub.currentPeriodEnd,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    initPoint: sub.initPoint,
  };
}

async function validateEnabledProducts(
  tenantId: string,
  items: QuoteItemInput[],
  reply: FastifyReply,
): Promise<boolean> {
  for (const item of items) {
    if (!isBillableProduct(item.product) || !planDefinition(item.product, item.plan)) {
      void reply.code(400).send({ error: 'invalid_body', message: `Plan inválido: ${item.product}/${item.plan}` });
      return false;
    }
    const row = await prisma.tenantProduct.findUnique({
      where: { tenantId_product: { tenantId, product: item.product } },
      select: { id: true },
    });
    if (!row) {
      void reply.code(400).send({
        error: 'product_not_enabled',
        message: `El producto ${item.product} no está habilitado para tu empresa.`,
        product: item.product,
      });
      return false;
    }
  }
  return true;
}

export async function registerBillingRoutes(
  app: FastifyInstance,
  options: BillingRouteOptions = {},
): Promise<void> {
  if (options.mercadoPagoFetch) {
    setBillingMpFetch(options.mercadoPagoFetch);
  }

  app.get('/billing/plans', async (request, reply) => {
    if (!requireTenant(request, reply)) {
      return;
    }
    return catalogForBilling();
  });

  app.get('/billing/status', async (request, reply) => {
    const tenantId = requireTenant(request, reply);
    if (!tenantId) {
      return;
    }

    let subscription = await prisma.subscription.findUnique({ where: { tenantId } });
    if (
      subscription &&
      ((subscription.status === 'pending' && subscription.mpPreapprovalId) ||
        subscription.pendingPreapprovalId) &&
      (!subscription.lastSyncAt ||
        Date.now() - subscription.lastSyncAt.getTime() > PENDING_SYNC_STALE_MS)
    ) {
      try {
        await syncSubscription(tenantId);
      } catch (error) {
        request.log.warn({ err: error }, 'No se pudo sincronizar la suscripción pendiente');
      }
      subscription = await prisma.subscription.findUnique({ where: { tenantId } });
    }

    const productRows = await prisma.tenantProduct.findMany({
      where: { tenantId },
      orderBy: { product: 'asc' },
    });

    const products = [];
    for (const row of productRows) {
      if (!isBillableProduct(row.product) && row.product !== 'tickets') {
        continue;
      }
      const billable = isBillableProduct(row.product) ? row.product : null;
      const limits = billable
        ? (await resolveProductLimits(tenantId, billable)).limits
        : {};
      products.push({
        product: row.product,
        status: row.status,
        plan: row.plan,
        trialEndsAt: row.trialEndsAt,
        graceEndsAt: row.graceEndsAt,
        billingExempt: row.billingExempt,
        limits,
      });
    }

    const agents = await prisma.user.count({
      where: { tenantId, role: { in: ['admin', 'agent'] } },
    });
    const catalogProducts = await prisma.catalogProduct.count({ where: { tenantId } });
    const aiConversationsThisMonth = await countAiConversationsThisMonth(tenantId);

    const crmLimits = await resolveProductLimits(tenantId, 'crm');
    const ecomLimits = productRows.some((r) => r.product === 'ecommerce')
      ? await resolveProductLimits(tenantId, 'ecommerce')
      : null;

    return {
      products,
      subscription: subscription ? subscriptionPayload(subscription) : null,
      usage: {
        aiConversationsThisMonth,
        aiConversationsLimit: crmLimits.limits.aiConversations ?? 0,
        agents,
        agentsLimit: crmLimits.limits.agents ?? 0,
        products: catalogProducts,
        productsLimit: ecomLimits ? (ecomLimits.limits.products ?? null) : null,
      },
    };
  });

  app.post<{ Body: QuoteBody }>(
    '/billing/quote',
    { schema: { body: quoteBodySchema() } },
    async (request, reply) => {
      if (!requireTenant(request, reply)) {
        return;
      }
      try {
        return quote({
          items: normalizeItems(request.body.items),
          extraAgents: request.body.extraAgents ?? 0,
        });
      } catch (error) {
        if (error instanceof QuoteError) {
          return reply.code(400).send({ error: 'invalid_body', message: error.message });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: QuoteBody }>(
    '/billing/subscribe',
    { schema: { body: quoteBodySchema() } },
    async (request, reply) => {
      const tenantId = requireTenant(request, reply);
      if (!tenantId) {
        return;
      }
      if (!(await isTenantAdmin(request.user.userId, tenantId))) {
        return reply.code(403).send({ error: 'forbidden' });
      }

      const items = normalizeItems(request.body.items);
      const extraAgents = request.body.extraAgents ?? 0;
      if (!(await validateEnabledProducts(tenantId, items, reply))) {
        return;
      }

      let quoted;
      try {
        quoted = quote({ items, extraAgents });
      } catch (error) {
        if (error instanceof QuoteError) {
          return reply.code(400).send({ error: 'invalid_body', message: error.message });
        }
        throw error;
      }

      const result = await withBillingLock(tenantId, async () => {
        const existing = await prisma.subscription.findUnique({ where: { tenantId } });
        // Tras cancelar (acceso hasta fin de período) el preapproval viejo ya no sirve: se puede
        // volver a suscribir sin esperar al próximo sync.
        if (
          existing?.status === 'authorized' &&
          !existing.cancelAtPeriodEnd &&
          existing.mpStatus !== 'cancelled'
        ) {
          return reply.code(409).send({
            error: 'subscription_active',
            message: 'Ya hay una suscripción autorizada. Usá change para modificarla.',
          });
        }

        const token = platformMpAccessToken();
        if (!token) {
          return reply.code(503).send({
            error: 'billing_not_configured',
            message: 'El cobro con Mercado Pago no está configurado en el servidor.',
          });
        }

        const user = await prisma.user.findFirst({
          where: { id: request.user.userId, tenantId },
          select: { email: true },
        });
        if (!user) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        try {
          const preapproval = await createPreapproval(
            {
              accessToken: token,
              reason: 'Suscripción Kora',
              externalReference: tenantId,
              payerEmail: user.email,
              amount: quoted.total,
              backUrl: subscriptionBackUrl(),
            },
            options.mercadoPagoFetch ?? fetch,
          );

          const data = {
            mpPreapprovalId: preapproval.id,
            mpStatus: preapproval.status,
            status: 'pending' as const,
            amount: quoted.total,
            extraAgents,
            items: items as unknown as Prisma.InputJsonValue,
            payerEmail: user.email,
            initPoint: preapproval.initPoint,
            cancelAtPeriodEnd: false,
            lastSyncAt: new Date(),
          };

          // Canceló y todavía corre un período pago: el checkout nuevo espera aparte. Si pisara la
          // suscripción, abrir un pago y no completarlo dejaría el acceso activo para siempre.
          const keepsPaidPeriod =
            existing !== null &&
            existing.mpPreapprovalId !== null &&
            existing.cancelAtPeriodEnd &&
            existing.status !== 'pending';
          if (keepsPaidPeriod) {
            await prisma.subscription.update({
              where: { tenantId },
              data: {
                pendingPreapprovalId: preapproval.id,
                pendingCheckout: {
                  amount: quoted.total,
                  extraAgents,
                  items,
                  payerEmail: user.email,
                  initPoint: preapproval.initPoint,
                } as unknown as Prisma.InputJsonValue,
                lastSyncAt: new Date(),
              },
            });
          } else {
            await prisma.subscription.upsert({
              where: { tenantId },
              create: { tenantId, ...data },
              update: data,
            });
            if (existing) {
              await retireDroppedProducts(
                tenantId,
                parseSubscriptionItems(existing.items),
                items,
                existing.currentPeriodEnd,
              );
            }
          }

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'billing.subscribe',
            entityType: 'subscription',
            entityId: tenantId,
            metadata: { amount: quoted.total, items, extraAgents, mpPreapprovalId: preapproval.id },
          });

          return { initPoint: preapproval.initPoint };
        } catch (error) {
          if (error instanceof MercadoPagoError) {
            request.log.error({ err: error }, 'No se pudo crear el preapproval');
            return reply.code(502).send({
              error: 'billing_provider_error',
              message: error.message,
            });
          }
          throw error;
        }
      });
      if (result === null) {
        return reply.code(409).send({
          error: 'billing_change_in_progress',
          message: 'Ya hay un cambio de suscripción en curso. Probá de nuevo en unos segundos.',
        });
      }
      return result;
    },
  );

  app.post<{ Body: QuoteBody }>(
    '/billing/change',
    { schema: { body: quoteBodySchema() } },
    async (request, reply) => {
      const tenantId = requireTenant(request, reply);
      if (!tenantId) {
        return;
      }
      if (!(await isTenantAdmin(request.user.userId, tenantId))) {
        return reply.code(403).send({ error: 'forbidden' });
      }

      const items = normalizeItems(request.body.items);
      const extraAgents = request.body.extraAgents ?? 0;
      if (!(await validateEnabledProducts(tenantId, items, reply))) {
        return;
      }

      let quoted;
      try {
        quoted = quote({ items, extraAgents });
      } catch (error) {
        if (error instanceof QuoteError) {
          return reply.code(400).send({ error: 'invalid_body', message: error.message });
        }
        throw error;
      }

      const result = await withBillingLock(tenantId, async () => {
        const subscription = await prisma.subscription.findUnique({ where: { tenantId } });
        if (!subscription?.mpPreapprovalId || subscription.status !== 'authorized') {
          return reply.code(404).send({
            error: 'subscription_not_found',
            message: 'No hay una suscripción autorizada para cambiar.',
          });
        }
        // Cancelada (acceso hasta fin de período): el preapproval de MP no se puede reactivar,
        // hay que suscribirse de nuevo. Sin esto se des-cancelaba solo en la base.
        if (subscription.cancelAtPeriodEnd || subscription.mpStatus === 'cancelled') {
          return reply.code(409).send({
            error: 'subscription_cancelled',
            message: 'La suscripción está cancelada. Suscribite de nuevo para cambiar de plan.',
          });
        }

        const token = platformMpAccessToken();
        if (!token) {
          return reply.code(503).send({
            error: 'billing_not_configured',
            message: 'El cobro con Mercado Pago no está configurado en el servidor.',
          });
        }

        try {
          await updatePreapproval(
            token,
            subscription.mpPreapprovalId,
            { amount: quoted.total },
            options.mercadoPagoFetch ?? fetch,
          );

          await prisma.subscription.update({
            where: { tenantId },
            data: {
              amount: quoted.total,
              extraAgents,
              items: items as unknown as Prisma.InputJsonValue,
              cancelAtPeriodEnd: false,
            },
          });

          for (const item of items) {
            await prisma.tenantProduct.updateMany({
              where: { tenantId, product: item.product },
              data: { plan: item.plan },
            });
          }
          await retireDroppedProducts(
            tenantId,
            parseSubscriptionItems(subscription.items),
            items,
            subscription.currentPeriodEnd,
          );

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'billing.change',
            entityType: 'subscription',
            entityId: tenantId,
            metadata: { amount: quoted.total, items, extraAgents },
          });

          const updated = await prisma.subscription.findUniqueOrThrow({ where: { tenantId } });
          return subscriptionPayload(updated);
        } catch (error) {
          if (error instanceof MercadoPagoError) {
            request.log.error({ err: error }, 'No se pudo actualizar el preapproval');
            return reply.code(502).send({
              error: 'billing_provider_error',
              message: error.message,
            });
          }
          throw error;
        }
      });
      if (result === null) {
        return reply.code(409).send({
          error: 'billing_change_in_progress',
          message: 'Ya hay un cambio de suscripción en curso. Probá de nuevo en unos segundos.',
        });
      }
      return result;
    },
  );

  app.post('/billing/cancel', async (request, reply) => {
    const tenantId = requireTenant(request, reply);
    if (!tenantId) {
      return;
    }
    if (!(await isTenantAdmin(request.user.userId, tenantId))) {
      return reply.code(403).send({ error: 'forbidden' });
    }

    const subscription = await prisma.subscription.findUnique({ where: { tenantId } });
    if (!subscription?.mpPreapprovalId) {
      return reply.code(404).send({
        error: 'subscription_not_found',
        message: 'No hay una suscripción para cancelar.',
      });
    }

    const token = platformMpAccessToken();
    if (!token) {
      return reply.code(503).send({
        error: 'billing_not_configured',
        message: 'El cobro con Mercado Pago no está configurado en el servidor.',
      });
    }

    try {
      await updatePreapproval(
        token,
        subscription.mpPreapprovalId,
        { status: 'cancelled' },
        options.mercadoPagoFetch ?? fetch,
      );

      const updated = await prisma.subscription.update({
        where: { tenantId },
        data: {
          cancelAtPeriodEnd: true,
          mpStatus: 'cancelled',
        },
      });

      await recordAudit({
        tenantId,
        actorUserId: request.user.userId,
        action: 'billing.cancel',
        entityType: 'subscription',
        entityId: tenantId,
        metadata: { currentPeriodEnd: updated.currentPeriodEnd?.toISOString() ?? null },
      });

      return subscriptionPayload(updated);
    } catch (error) {
      if (error instanceof MercadoPagoError) {
        request.log.error({ err: error }, 'No se pudo cancelar el preapproval');
        return reply.code(502).send({
          error: 'billing_provider_error',
          message: error.message,
        });
      }
      throw error;
    }
  });

  // Webhook público: siempre 200; nunca confiar en el body — consultar MP.
  app.post('/public/mp/subscription-webhook', async (request, reply) => {
    try {
      const body = request.body;
      let preapprovalId: string | null = null;
      let tenantId: string | null = null;
      // El body no es de fiar: solo se usa para sacar el id del preapproval y el tenant se
      // resuelve SIEMPRE por la base (Subscription.mpPreapprovalId).

      if (typeof body === 'object' && body !== null) {
        const record = body as Record<string, unknown>;
        const data = record.data;
        if (typeof data === 'object' && data !== null) {
          const id = (data as Record<string, unknown>).id;
          if (typeof id === 'string' || typeof id === 'number') {
            preapprovalId = String(id);
          }
        }
        if (!preapprovalId && (typeof record.id === 'string' || typeof record.id === 'number')) {
          preapprovalId = String(record.id);
        }
      }

      const query = request.query as Record<string, unknown>;
      if (!preapprovalId && typeof query?.['data.id'] === 'string') {
        preapprovalId = query['data.id'];
      }
      if (!preapprovalId && typeof query?.id === 'string') {
        preapprovalId = query.id;
      }

      if (preapprovalId) {
        const sub = await prisma.subscription.findFirst({
          where: {
            OR: [{ mpPreapprovalId: preapprovalId }, { pendingPreapprovalId: preapprovalId }],
          },
          select: { tenantId: true },
        });
        if (sub) {
          tenantId = sub.tenantId;
        }
      }

      if (tenantId) {
        await syncSubscription(tenantId);
      }
    } catch (error) {
      request.log.error({ err: error }, 'Webhook de suscripción MP falló (se responde 200 igual)');
    }
    return reply.code(200).send({ ok: true });
  });
}
