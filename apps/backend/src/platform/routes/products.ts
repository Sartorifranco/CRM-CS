import type { Product, ProductStatus } from '@prisma/client';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../db/prisma';
import { recordAudit } from '../../lib/audit-log';
import { trialEndsAtFrom } from '../plans';
import { isTenantAdmin } from '../../lib/tenant-admin';
import {
  isProductId,
  productCatalogEntry,
  PRODUCTS,
  type ProductCatalogEntry,
} from '../products';

interface ProductParams {
  product: string;
}

export interface ProductListItem {
  id: Product;
  name: ProductCatalogEntry['name'];
  description: string;
  available: boolean;
  status: ProductStatus | null;
  trialEndsAt: string | null;
}

function requireTenant(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const tenantId = request.tenantId;
  if (!tenantId || !request.user?.userId) {
    void reply.code(401).send({ error: 'unauthorized' });
    return undefined;
  }
  return tenantId;
}

function serializeProductItem(
  entry: ProductCatalogEntry,
  row: { status: ProductStatus; trialEndsAt: Date | null } | null | undefined,
): ProductListItem {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    available: entry.available,
    status: row?.status ?? null,
    trialEndsAt: row?.trialEndsAt?.toISOString() ?? null,
  };
}

export async function registerProductRoutes(app: FastifyInstance): Promise<void> {
  app.get('/products', async (request, reply) => {
    const tenantId = requireTenant(request, reply);
    if (!tenantId) {
      return;
    }

    const rows = await prisma.tenantProduct.findMany({
      where: { tenantId },
      select: { product: true, status: true, trialEndsAt: true },
    });
    const byProduct = new Map(rows.map((row) => [row.product, row]));

    return {
      products: PRODUCTS.map((entry) => serializeProductItem(entry, byProduct.get(entry.id))),
    };
  });

  app.post<{ Params: ProductParams }>(
    '/products/:product/trial',
    {
      schema: {
        params: {
          type: 'object',
          required: ['product'],
          additionalProperties: false,
          properties: {
            product: { type: 'string', enum: ['crm', 'ecommerce', 'tickets'] },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenant(request, reply);
      if (!tenantId) {
        return;
      }

      if (!(await isTenantAdmin(request.user.userId, tenantId))) {
        return reply.code(403).send({ error: 'forbidden' });
      }

      const productParam = request.params.product;
      if (!isProductId(productParam)) {
        return reply.code(404).send({ error: 'product_not_found' });
      }

      const entry = productCatalogEntry(productParam);
      if (!entry) {
        return reply.code(404).send({ error: 'product_not_found' });
      }
      if (!entry.available) {
        return reply.code(400).send({ error: 'product_not_available' });
      }

      const existing = await prisma.tenantProduct.findUnique({
        where: { tenantId_product: { tenantId, product: productParam } },
        select: { id: true },
      });
      if (existing) {
        return reply.code(409).send({ error: 'product_already_enabled' });
      }

      const trialEndsAt = trialEndsAtFrom();
      const created = await prisma.tenantProduct.create({
        data: {
          tenantId,
          product: productParam,
          status: 'trialing',
          trialEndsAt,
        },
        select: { status: true, trialEndsAt: true },
      });

      await recordAudit({
        tenantId,
        actorUserId: request.user.userId,
        action: 'product.trial_started',
        entityType: 'tenant_product',
        entityId: productParam,
        metadata: { product: productParam, trialEndsAt: trialEndsAt.toISOString() },
      });

      return reply.code(201).send(serializeProductItem(entry, created));
    },
  );
}
