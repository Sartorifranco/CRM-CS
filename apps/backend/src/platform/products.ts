import type { Product, ProductStatus } from '@prisma/client';
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { prisma } from '../db/prisma';

export interface ProductCatalogEntry {
  id: Product;
  name: 'Kora CRM' | 'Kora E-commerce' | 'Kora Tickets';
  description: string;
  available: boolean;
}

export const PRODUCTS: readonly ProductCatalogEntry[] = [
  {
    id: 'crm',
    name: 'Kora CRM',
    description: 'Conversaciones, negocios, campañas y seguimiento de clientes.',
    available: true,
  },
  {
    id: 'ecommerce',
    name: 'Kora E-commerce',
    description: 'Tienda online con catálogo, pedidos y pagos.',
    available: false,
  },
  {
    id: 'tickets',
    name: 'Kora Tickets',
    description: 'Mesa de ayuda con tickets, prioridades y SLA.',
    available: false,
  },
] as const;

export const ACCESS_STATUSES: ReadonlySet<ProductStatus> = new Set([
  'trialing',
  'active',
  'past_due',
]);

export function productCatalogEntry(product: Product): ProductCatalogEntry | undefined {
  return PRODUCTS.find((entry) => entry.id === product);
}

export function isProductId(value: string): value is Product {
  return PRODUCTS.some((entry) => entry.id === value);
}

export async function getProductStatus(
  tenantId: string,
  product: Product,
): Promise<ProductStatus | null> {
  const row = await prisma.tenantProduct.findUnique({
    where: { tenantId_product: { tenantId, product } },
    select: { status: true },
  });
  return row?.status ?? null;
}

export async function hasProductAccess(
  tenantId: string,
  product: Product,
): Promise<boolean> {
  const status = await getProductStatus(tenantId, product);
  return status !== null && ACCESS_STATUSES.has(status);
}

export function requireProduct(product: Product): preHandlerHookHandler {
  return async function requireProductHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    const status = await getProductStatus(tenantId, product);
    if (status === null || !ACCESS_STATUSES.has(status)) {
      return reply.code(402).send({
        error: 'product_inactive',
        product,
        status,
      });
    }
  };
}
