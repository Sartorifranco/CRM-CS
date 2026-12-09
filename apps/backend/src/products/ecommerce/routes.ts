import { randomUUID } from 'node:crypto';
import { CatalogProductStatus, Prisma, StoreStatus } from '@prisma/client';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../db/prisma';
import { recordAudit } from '../../lib/audit-log';
import { requireProduct } from '../../platform/products';
import { productsLimitForTenant } from '../../platform/usage';
import {
  decodeAndValidateImage,
  extensionForContentType,
  ImageValidationError,
} from './image-validation';
import { getMediaStorage } from './media-storage';
import {
  isValidCompareAtPrice,
  serializeImage,
  serializeProduct,
  serializeProductSummary,
  serializeStockMovement,
  serializeStore,
  serializeVariant,
} from './serialize';
import { isValidStoreSlug, uniqueProductSlug } from './slug';
import { registerStoreOrderRoutes } from './storefront';

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const PRODUCTS_LIST_LIMIT = 500;
const MAX_IMAGES_PER_PRODUCT = 10;
const IMAGE_BODY_LIMIT = 5 * 1024 * 1024;
const STOCK_MOVEMENTS_DEFAULT_LIMIT = 50;
const STOCK_MOVEMENTS_MAX_LIMIT = 200;

const PRODUCT_STATUSES = ['draft', 'active', 'archived'] as const;
const STORE_STATUSES = ['draft', 'published'] as const;

const idParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

const productDetailSelect = {
  id: true,
  name: true,
  slug: true,
  description: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  category: { select: { id: true, name: true } },
  variants: { orderBy: [{ position: 'asc' as const }, { id: 'asc' as const }] },
  images: { orderBy: [{ position: 'asc' as const }, { id: 'asc' as const }] },
} satisfies Prisma.CatalogProductSelect;

type VariantInput = {
  sku: string;
  price: number;
  compareAtPrice?: number | null;
  attributes?: Record<string, string>;
  stock?: number;
};

function requireTenant(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const tenantId = request.tenantId;
  if (!tenantId) {
    void reply.code(401).send({ error: 'unauthorized' });
    return undefined;
  }
  return tenantId;
}

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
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

function isUniqueViolation(error: unknown, field?: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  if (!field) return true;
  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.includes(field);
  }
  if (typeof target === 'string') {
    return target.includes(field);
  }
  return true;
}

function normalizeAttributes(
  value: Record<string, string> | undefined,
): Record<string, string> {
  if (!value) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof k === 'string' && typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

function validateVariantPrices(
  price: number,
  compareAtPrice: number | null | undefined,
  reply: FastifyReply,
): boolean {
  if (!isValidCompareAtPrice(price, compareAtPrice)) {
    void reply.code(400).send({
      error: 'invalid_compare_price',
      message: 'El precio tachado tiene que ser mayor que el precio.',
    });
    return false;
  }
  return true;
}

async function loadProduct(tenantId: string, productId: string) {
  return prisma.catalogProduct.findFirst({
    where: { id: productId, tenantId },
    select: productDetailSelect,
  });
}

async function nextCategoryPosition(tenantId: string): Promise<number> {
  const last = await prisma.productCategory.findFirst({
    where: { tenantId },
    orderBy: { position: 'desc' },
    select: { position: true },
  });
  return (last?.position ?? -1) + 1;
}

async function nextImagePosition(productId: string): Promise<number> {
  const last = await prisma.productImage.findFirst({
    where: { productId },
    orderBy: { position: 'desc' },
    select: { position: true },
  });
  return (last?.position ?? -1) + 1;
}

async function allocateProductSlug(
  tenantId: string,
  name: string,
  excludeProductId?: string,
): Promise<string> {
  return uniqueProductSlug(name, async (slug) => {
    const existing = await prisma.catalogProduct.findFirst({
      where: {
        tenantId,
        slug,
        ...(excludeProductId ? { id: { not: excludeProductId } } : {}),
      },
      select: { id: true },
    });
    return existing !== null;
  });
}

export async function registerEcommerceRoutes(app: FastifyInstance): Promise<void> {
  // Ruta pública de medios (también en PUBLIC_PREFIXES).
  app.get<{ Params: { '*': string } }>('/media/*', async (request, reply) => {
    const key = request.params['*'];
    if (!key) {
      return reply.code(404).send({ error: 'not_found' });
    }
    const storage = getMediaStorage();
    const object = await storage.get(key);
    if (!object) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply
      .header('Content-Type', object.contentType)
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('X-Content-Type-Options', 'nosniff')
      .send(object.data);
  });

  await app.register(async (scoped) => {
    scoped.addHook('preHandler', requireProduct('ecommerce'));

    // ── Tienda ──────────────────────────────────────────────────────────────

    scoped.get('/store', async (request, reply) => {
      const tenantId = requireTenant(request, reply);
      if (!tenantId) return;

      try {
        const store = await prisma.store.findUnique({ where: { tenantId } });
        if (!store) {
          return reply.code(404).send({ error: 'store_not_found' });
        }
        return serializeStore(store);
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    });

    scoped.put<{
      Body: {
        name: string;
        slug: string;
        currency?: string;
        contactEmail?: string | null;
        contactPhone?: string | null;
        status?: StoreStatus;
        pickupEnabled?: boolean;
        pickupAddress?: string | null;
        shippingEnabled?: boolean;
        shippingCost?: number;
        notifyEmail?: boolean;
        notifyWhatsApp?: boolean;
      };
    }>(
      '/store',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'slug'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 120 },
              slug: { type: 'string', minLength: 3, maxLength: 40 },
              currency: { type: 'string', minLength: 3, maxLength: 3 },
              contactEmail: { type: ['string', 'null'], maxLength: 254 },
              contactPhone: { type: ['string', 'null'], maxLength: 40 },
              status: { type: 'string', enum: [...STORE_STATUSES] },
              pickupEnabled: { type: 'boolean' },
              pickupAddress: { type: ['string', 'null'], maxLength: 500 },
              shippingEnabled: { type: 'boolean' },
              shippingCost: { type: 'number', minimum: 0, maximum: 99999999.99 },
              notifyEmail: { type: 'boolean' },
              notifyWhatsApp: { type: 'boolean' },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const name = request.body.name.trim();
        const slug = request.body.slug.trim().toLowerCase();
        if (!name) {
          return reply.code(400).send({ error: 'invalid_body' });
        }
        if (!isValidStoreSlug(slug)) {
          return reply.code(400).send({
            error: 'invalid_slug',
            message: 'El slug debe tener 3–40 caracteres: letras minúsculas, números y guiones.',
          });
        }

        const currency = (request.body.currency ?? 'ARS').toUpperCase();
        const contactEmail =
          request.body.contactEmail === undefined
            ? undefined
            : request.body.contactEmail === null
              ? null
              : request.body.contactEmail.trim() || null;
        const contactPhone =
          request.body.contactPhone === undefined
            ? undefined
            : request.body.contactPhone === null
              ? null
              : request.body.contactPhone.trim() || null;
        const status = request.body.status;
        const pickupEnabled = request.body.pickupEnabled;
        const pickupAddress =
          request.body.pickupAddress === undefined
            ? undefined
            : request.body.pickupAddress === null
              ? null
              : request.body.pickupAddress.trim() || null;
        const shippingEnabled = request.body.shippingEnabled;
        const shippingCost = request.body.shippingCost;
        const notifyEmail = request.body.notifyEmail;
        const notifyWhatsApp = request.body.notifyWhatsApp;

        try {
          const existing = await prisma.store.findUnique({ where: { tenantId } });
          let store;
          if (existing) {
            store = await prisma.store.update({
              where: { tenantId },
              data: {
                name,
                slug,
                ...(request.body.currency !== undefined ? { currency } : {}),
                ...(contactEmail !== undefined ? { contactEmail } : {}),
                ...(contactPhone !== undefined ? { contactPhone } : {}),
                ...(status !== undefined ? { status } : {}),
                ...(pickupEnabled !== undefined ? { pickupEnabled } : {}),
                ...(pickupAddress !== undefined ? { pickupAddress } : {}),
                ...(shippingEnabled !== undefined ? { shippingEnabled } : {}),
                ...(shippingCost !== undefined ? { shippingCost } : {}),
                ...(notifyEmail !== undefined ? { notifyEmail } : {}),
                ...(notifyWhatsApp !== undefined ? { notifyWhatsApp } : {}),
              },
            });
          } else {
            store = await prisma.store.create({
              data: {
                tenantId,
                name,
                slug,
                currency,
                contactEmail: contactEmail ?? null,
                contactPhone: contactPhone ?? null,
                status: status ?? 'draft',
                pickupEnabled: pickupEnabled ?? true,
                pickupAddress: pickupAddress ?? null,
                shippingEnabled: shippingEnabled ?? false,
                shippingCost: shippingCost ?? 0,
                notifyEmail: notifyEmail ?? true,
                notifyWhatsApp: notifyWhatsApp ?? false,
              },
            });
          }

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: existing ? 'store.updated' : 'store.created',
            entityType: 'store',
            entityId: store.id,
            metadata: { slug: store.slug, status: store.status },
          });

          return serializeStore(store);
        } catch (error) {
          if (isUniqueViolation(error, 'slug')) {
            return reply.code(409).send({
              error: 'slug_taken',
              message: 'Ese slug de tienda ya está en uso.',
            });
          }
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    registerStoreOrderRoutes(scoped);

    // ── Categorías ──────────────────────────────────────────────────────────

    scoped.get('/store/categories', async (request, reply) => {
      const tenantId = requireTenant(request, reply);
      if (!tenantId) return;

      try {
        const rows = await prisma.productCategory.findMany({
          where: { tenantId },
          orderBy: [{ position: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            name: true,
            position: true,
            _count: { select: { products: true } },
          },
        });
        return {
          categories: rows.map((row) => ({
            id: row.id,
            name: row.name,
            position: row.position,
            productCount: row._count.products,
          })),
        };
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    });

    scoped.post<{ Body: { name: string } }>(
      '/store/categories',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['name'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 80 },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const name = request.body.name.trim();
        if (!name) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        try {
          const position = await nextCategoryPosition(tenantId);
          const category = await prisma.productCategory.create({
            data: { tenantId, name, position },
            select: { id: true, name: true, position: true },
          });
          return reply.code(201).send({ ...category, productCount: 0 });
        } catch (error) {
          if (isUniqueViolation(error)) {
            return reply.code(409).send({
              error: 'category_exists',
              message: 'Ya existe una categoría con ese nombre.',
            });
          }
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.patch<{
      Params: { id: string };
      Body: { name?: string; position?: number };
    }>(
      '/store/categories/:id',
      {
        schema: {
          params: idParamsSchema,
          body: {
            type: 'object',
            additionalProperties: false,
            minProperties: 1,
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 80 },
              position: { type: 'integer' },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const existing = await prisma.productCategory.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }

        const name =
          request.body.name === undefined ? undefined : request.body.name.trim();
        if (name !== undefined && !name) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        try {
          const category = await prisma.productCategory.update({
            where: { id: existing.id },
            data: {
              ...(name !== undefined ? { name } : {}),
              ...(request.body.position !== undefined
                ? { position: request.body.position }
                : {}),
            },
            select: {
              id: true,
              name: true,
              position: true,
              _count: { select: { products: true } },
            },
          });
          return {
            id: category.id,
            name: category.name,
            position: category.position,
            productCount: category._count.products,
          };
        } catch (error) {
          if (isUniqueViolation(error)) {
            return reply.code(409).send({
              error: 'category_exists',
              message: 'Ya existe una categoría con ese nombre.',
            });
          }
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.delete<{ Params: { id: string } }>(
      '/store/categories/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const existing = await prisma.productCategory.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }

        try {
          await prisma.productCategory.delete({ where: { id: existing.id } });
          return reply.code(204).send();
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    // ── Productos ───────────────────────────────────────────────────────────

    scoped.get<{
      Querystring: {
        search?: string;
        categoryId?: string;
        status?: CatalogProductStatus;
        lowStock?: boolean;
      };
    }>(
      '/store/products',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              search: { type: 'string', maxLength: 120 },
              categoryId: { type: 'string', pattern: UUID_PATTERN },
              status: { type: 'string', enum: [...PRODUCT_STATUSES] },
              lowStock: { type: 'boolean' },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const search = request.query.search?.trim();
        const where: Prisma.CatalogProductWhereInput = {
          tenantId,
          ...(request.query.categoryId ? { categoryId: request.query.categoryId } : {}),
          ...(request.query.status ? { status: request.query.status } : {}),
          ...(request.query.lowStock
            ? { variants: { some: { stock: { lte: 3 } } } }
            : {}),
          ...(search
            ? {
                OR: [
                  { name: { contains: search, mode: 'insensitive' } },
                  {
                    variants: {
                      some: { sku: { contains: search, mode: 'insensitive' } },
                    },
                  },
                ],
              }
            : {}),
        };

        try {
          const rows = await prisma.catalogProduct.findMany({
            where,
            take: PRODUCTS_LIST_LIMIT,
            orderBy: { updatedAt: 'desc' },
            select: {
              id: true,
              name: true,
              slug: true,
              status: true,
              updatedAt: true,
              category: { select: { id: true, name: true } },
              variants: { select: { price: true, stock: true } },
              images: { select: { storageKey: true, position: true } },
            },
          });
          return { products: rows.map(serializeProductSummary) };
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.post<{
      Body: {
        name: string;
        description?: string;
        categoryId?: string | null;
        status?: CatalogProductStatus;
        variants: VariantInput[];
      };
    }>(
      '/store/products',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'variants'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 200 },
              description: { type: 'string', maxLength: 10_000 },
              categoryId: { type: ['string', 'null'], pattern: UUID_PATTERN },
              status: { type: 'string', enum: [...PRODUCT_STATUSES] },
              variants: {
                type: 'array',
                minItems: 1,
                maxItems: 100,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['sku', 'price'],
                  properties: {
                    sku: { type: 'string', minLength: 1, maxLength: 64 },
                    price: { type: 'number', minimum: 0 },
                    compareAtPrice: { type: ['number', 'null'], minimum: 0 },
                    attributes: {
                      type: 'object',
                      additionalProperties: { type: 'string' },
                    },
                    stock: { type: 'integer', minimum: 0 },
                  },
                },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const name = request.body.name.trim();
        if (!name) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        for (const variant of request.body.variants) {
          if (!validateVariantPrices(variant.price, variant.compareAtPrice, reply)) {
            return;
          }
        }

        const skus = request.body.variants.map((v) => v.sku.trim());
        if (skus.some((s) => !s) || new Set(skus).size !== skus.length) {
          return reply.code(400).send({
            error: 'invalid_body',
            message: 'Los SKU no pueden estar vacíos ni repetirse.',
          });
        }

        const categoryId =
          request.body.categoryId === undefined || request.body.categoryId === null
            ? null
            : request.body.categoryId;

        if (categoryId) {
          const category = await prisma.productCategory.findFirst({
            where: { id: categoryId, tenantId },
            select: { id: true },
          });
          if (!category) {
            return reply.code(404).send({ error: 'category_not_found' });
          }
        }

        const productsLimit = await productsLimitForTenant(tenantId);
        if (productsLimit !== null) {
          const currentCount = await prisma.catalogProduct.count({ where: { tenantId } });
          if (currentCount >= productsLimit) {
            return reply.code(409).send({
              error: 'plan_limit',
              message: `Tu plan permite hasta ${productsLimit} productos. Pasá a Pro para publicar más.`,
            });
          }
        }

        try {
          const slug = await allocateProductSlug(tenantId, name);
          const created = await prisma.$transaction(async (tx) => {
            const product = await tx.catalogProduct.create({
              data: {
                tenantId,
                name,
                slug,
                description: request.body.description ?? '',
                categoryId,
                status: request.body.status ?? 'draft',
              },
            });

            for (let i = 0; i < request.body.variants.length; i += 1) {
              const input = request.body.variants[i]!;
              const stock = input.stock ?? 0;
              const variant = await tx.productVariant.create({
                data: {
                  tenantId,
                  productId: product.id,
                  sku: input.sku.trim(),
                  price: input.price,
                  compareAtPrice:
                    input.compareAtPrice === undefined || input.compareAtPrice === null
                      ? null
                      : input.compareAtPrice,
                  attributes: normalizeAttributes(input.attributes),
                  stock,
                  position: i,
                },
              });
              if (stock > 0) {
                await tx.stockMovement.create({
                  data: {
                    tenantId,
                    variantId: variant.id,
                    delta: stock,
                    stockAfter: stock,
                    reason: 'initial',
                    userId: request.user.userId,
                  },
                });
              }
            }

            return tx.catalogProduct.findFirstOrThrow({
              where: { id: product.id, tenantId },
              select: productDetailSelect,
            });
          });

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'catalog_product.created',
            entityType: 'catalog_product',
            entityId: created.id,
            metadata: { name: created.name, slug: created.slug },
          });

          return reply.code(201).send(serializeProduct(created));
        } catch (error) {
          if (isUniqueViolation(error, 'sku')) {
            return reply.code(409).send({
              error: 'sku_taken',
              message: 'Ese SKU ya está en uso en esta tienda.',
            });
          }
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.get<{ Params: { id: string } }>(
      '/store/products/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        try {
          const product = await loadProduct(tenantId, request.params.id);
          if (!product) {
            return reply.code(404).send({ error: 'not_found' });
          }
          return serializeProduct(product);
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.patch<{
      Params: { id: string };
      Body: {
        name?: string;
        description?: string;
        categoryId?: string | null;
        status?: CatalogProductStatus;
      };
    }>(
      '/store/products/:id',
      {
        schema: {
          params: idParamsSchema,
          body: {
            type: 'object',
            additionalProperties: false,
            minProperties: 1,
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 200 },
              description: { type: 'string', maxLength: 10_000 },
              categoryId: { type: ['string', 'null'], pattern: UUID_PATTERN },
              status: { type: 'string', enum: [...PRODUCT_STATUSES] },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const existing = await prisma.catalogProduct.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true, name: true },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }

        const name =
          request.body.name === undefined ? undefined : request.body.name.trim();
        if (name !== undefined && !name) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        if (request.body.categoryId) {
          const category = await prisma.productCategory.findFirst({
            where: { id: request.body.categoryId, tenantId },
            select: { id: true },
          });
          if (!category) {
            return reply.code(404).send({ error: 'category_not_found' });
          }
        }

        try {
          let slug: string | undefined;
          if (name !== undefined && name !== existing.name) {
            slug = await allocateProductSlug(tenantId, name, existing.id);
          }

          await prisma.catalogProduct.update({
            where: { id: existing.id },
            data: {
              ...(name !== undefined ? { name } : {}),
              ...(slug !== undefined ? { slug } : {}),
              ...(request.body.description !== undefined
                ? { description: request.body.description }
                : {}),
              ...(request.body.categoryId !== undefined
                ? { categoryId: request.body.categoryId }
                : {}),
              ...(request.body.status !== undefined ? { status: request.body.status } : {}),
            },
          });

          const product = await loadProduct(tenantId, existing.id);
          return serializeProduct(product!);
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.delete<{ Params: { id: string } }>(
      '/store/products/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const existing = await prisma.catalogProduct.findFirst({
          where: { id: request.params.id, tenantId },
          select: {
            id: true,
            images: { select: { storageKey: true } },
          },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }

        try {
          const storage = getMediaStorage();
          for (const image of existing.images) {
            await storage.delete(image.storageKey);
          }
          await prisma.catalogProduct.delete({ where: { id: existing.id } });
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'catalog_product.deleted',
            entityType: 'catalog_product',
            entityId: existing.id,
          });
          return reply.code(204).send();
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    // ── Variantes ───────────────────────────────────────────────────────────

    scoped.post<{
      Params: { id: string };
      Body: VariantInput;
    }>(
      '/store/products/:id/variants',
      {
        schema: {
          params: idParamsSchema,
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['sku', 'price'],
            properties: {
              sku: { type: 'string', minLength: 1, maxLength: 64 },
              price: { type: 'number', minimum: 0 },
              compareAtPrice: { type: ['number', 'null'], minimum: 0 },
              attributes: {
                type: 'object',
                additionalProperties: { type: 'string' },
              },
              stock: { type: 'integer', minimum: 0 },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const product = await prisma.catalogProduct.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!product) {
          return reply.code(404).send({ error: 'not_found' });
        }

        if (!validateVariantPrices(request.body.price, request.body.compareAtPrice, reply)) {
          return;
        }

        const sku = request.body.sku.trim();
        if (!sku) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        const stock = request.body.stock ?? 0;

        try {
          const variant = await prisma.$transaction(async (tx) => {
            const last = await tx.productVariant.findFirst({
              where: { productId: product.id },
              orderBy: { position: 'desc' },
              select: { position: true },
            });
            const position = (last?.position ?? -1) + 1;

            const created = await tx.productVariant.create({
              data: {
                tenantId,
                productId: product.id,
                sku,
                price: request.body.price,
                compareAtPrice:
                  request.body.compareAtPrice === undefined ||
                  request.body.compareAtPrice === null
                    ? null
                    : request.body.compareAtPrice,
                attributes: normalizeAttributes(request.body.attributes),
                stock,
                position,
              },
            });

            if (stock > 0) {
              await tx.stockMovement.create({
                data: {
                  tenantId,
                  variantId: created.id,
                  delta: stock,
                  stockAfter: stock,
                  reason: 'initial',
                  userId: request.user.userId,
                },
              });
            }

            return created;
          });

          return reply.code(201).send(serializeVariant(variant));
        } catch (error) {
          if (isUniqueViolation(error, 'sku')) {
            return reply.code(409).send({
              error: 'sku_taken',
              message: 'Ese SKU ya está en uso en esta tienda.',
            });
          }
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.patch<{
      Params: { id: string };
      Body: {
        sku?: string;
        price?: number;
        compareAtPrice?: number | null;
        attributes?: Record<string, string>;
      };
    }>(
      '/store/variants/:id',
      {
        schema: {
          params: idParamsSchema,
          body: {
            type: 'object',
            additionalProperties: false,
            minProperties: 1,
            properties: {
              sku: { type: 'string', minLength: 1, maxLength: 64 },
              price: { type: 'number', minimum: 0 },
              compareAtPrice: { type: ['number', 'null'], minimum: 0 },
              attributes: {
                type: 'object',
                additionalProperties: { type: 'string' },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const existing = await prisma.productVariant.findFirst({
          where: { id: request.params.id, tenantId },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }

        const nextPrice = request.body.price ?? Number(existing.price);
        const nextCompare =
          request.body.compareAtPrice !== undefined
            ? request.body.compareAtPrice
            : existing.compareAtPrice === null
              ? null
              : Number(existing.compareAtPrice);

        if (!validateVariantPrices(nextPrice, nextCompare, reply)) {
          return;
        }

        const sku =
          request.body.sku === undefined ? undefined : request.body.sku.trim();
        if (sku !== undefined && !sku) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        try {
          const variant = await prisma.productVariant.update({
            where: { id: existing.id },
            data: {
              ...(sku !== undefined ? { sku } : {}),
              ...(request.body.price !== undefined ? { price: request.body.price } : {}),
              ...(request.body.compareAtPrice !== undefined
                ? { compareAtPrice: request.body.compareAtPrice }
                : {}),
              ...(request.body.attributes !== undefined
                ? { attributes: normalizeAttributes(request.body.attributes) }
                : {}),
            },
          });
          return serializeVariant(variant);
        } catch (error) {
          if (isUniqueViolation(error, 'sku')) {
            return reply.code(409).send({
              error: 'sku_taken',
              message: 'Ese SKU ya está en uso en esta tienda.',
            });
          }
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.delete<{ Params: { id: string } }>(
      '/store/variants/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const existing = await prisma.productVariant.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true, productId: true },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }

        const count = await prisma.productVariant.count({
          where: { productId: existing.productId, tenantId },
        });
        if (count <= 1) {
          return reply.code(409).send({
            error: 'last_variant',
            message: 'El producto tiene que tener al menos una variante.',
          });
        }

        try {
          await prisma.productVariant.delete({ where: { id: existing.id } });
          return reply.code(204).send();
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    // ── Stock ───────────────────────────────────────────────────────────────

    scoped.post<{
      Params: { id: string };
      Body: { mode: 'set' | 'add'; quantity: number; note?: string };
    }>(
      '/store/variants/:id/stock',
      {
        schema: {
          params: idParamsSchema,
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['mode', 'quantity'],
            properties: {
              mode: { type: 'string', enum: ['set', 'add'] },
              quantity: { type: 'integer' },
              note: { type: 'string', maxLength: 500 },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const existing = await prisma.productVariant.findFirst({
          where: { id: request.params.id, tenantId },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }

        const { mode, quantity, note } = request.body;
        const nextStock = mode === 'set' ? quantity : existing.stock + quantity;
        if (nextStock < 0) {
          return reply.code(400).send({
            error: 'negative_stock',
            message: 'El stock no puede quedar negativo.',
          });
        }
        const delta = nextStock - existing.stock;

        try {
          const result = await prisma.$transaction(async (tx) => {
            const variant = await tx.productVariant.update({
              where: { id: existing.id },
              data: { stock: nextStock },
            });
            const movement = await tx.stockMovement.create({
              data: {
                tenantId,
                variantId: existing.id,
                delta,
                stockAfter: nextStock,
                reason: 'manual_adjustment',
                note: note?.trim() || null,
                userId: request.user.userId,
              },
            });
            return { variant, movement };
          });

          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'stock.adjusted',
            entityType: 'product_variant',
            entityId: existing.id,
            metadata: {
              mode,
              quantity,
              delta: result.movement.delta,
              stockAfter: result.movement.stockAfter,
            },
          });

          return {
            variant: serializeVariant(result.variant),
            movement: {
              id: result.movement.id,
              delta: result.movement.delta,
              stockAfter: result.movement.stockAfter,
              reason: result.movement.reason,
              note: result.movement.note,
              createdAt: result.movement.createdAt.toISOString(),
            },
          };
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.get<{
      Querystring: { variantId?: string; productId?: string; limit?: number };
    }>(
      '/store/stock-movements',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              variantId: { type: 'string', pattern: UUID_PATTERN },
              productId: { type: 'string', pattern: UUID_PATTERN },
              limit: { type: 'integer', minimum: 1, maximum: STOCK_MOVEMENTS_MAX_LIMIT },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const limit = request.query.limit ?? STOCK_MOVEMENTS_DEFAULT_LIMIT;

        try {
          const rows = await prisma.stockMovement.findMany({
            where: {
              tenantId,
              ...(request.query.variantId ? { variantId: request.query.variantId } : {}),
              ...(request.query.productId
                ? { variant: { productId: request.query.productId } }
                : {}),
            },
            take: limit,
            orderBy: { createdAt: 'desc' },
            include: {
              user: { select: { id: true, name: true } },
              variant: {
                select: {
                  id: true,
                  sku: true,
                  productId: true,
                  product: { select: { name: true } },
                },
              },
            },
          });
          return { movements: rows.map(serializeStockMovement) };
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    // ── Imágenes ────────────────────────────────────────────────────────────

    scoped.post<{
      Params: { id: string };
      Body: { contentType: string; dataBase64: string };
    }>(
      '/store/products/:id/images',
      {
        bodyLimit: IMAGE_BODY_LIMIT,
        schema: {
          params: idParamsSchema,
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['contentType', 'dataBase64'],
            properties: {
              contentType: {
                type: 'string',
                enum: ['image/jpeg', 'image/png', 'image/webp'],
              },
              dataBase64: { type: 'string', minLength: 1 },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const product = await prisma.catalogProduct.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true, _count: { select: { images: true } } },
        });
        if (!product) {
          return reply.code(404).send({ error: 'not_found' });
        }
        if (product._count.images >= MAX_IMAGES_PER_PRODUCT) {
          return reply.code(409).send({
            error: 'too_many_images',
            message: 'Máximo 10 imágenes por producto.',
          });
        }

        let decoded: ReturnType<typeof decodeAndValidateImage>;
        try {
          decoded = decodeAndValidateImage(
            request.body.dataBase64,
            request.body.contentType,
          );
        } catch (error) {
          if (error instanceof ImageValidationError) {
            const status = error.code === 'image_too_large' ? 413 : 400;
            return reply.code(status).send({
              error: error.code,
              message: error.message,
            });
          }
          throw error;
        }

        const ext = extensionForContentType(decoded.contentType);
        const storageKey = `${tenantId}/${randomUUID()}.${ext}`;
        const storage = getMediaStorage();

        try {
          await storage.put(storageKey, decoded.data, decoded.contentType);
          const position = await nextImagePosition(product.id);
          const image = await prisma.productImage.create({
            data: {
              tenantId,
              productId: product.id,
              storageKey,
              contentType: decoded.contentType,
              size: decoded.data.length,
              position,
            },
          });
          return reply.code(201).send(serializeImage(image));
        } catch (error) {
          await storage.delete(storageKey).catch(() => undefined);
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.patch<{
      Params: { id: string };
      Body: { imageIds: string[] };
    }>(
      '/store/products/:id/images/order',
      {
        schema: {
          params: idParamsSchema,
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['imageIds'],
            properties: {
              imageIds: {
                type: 'array',
                minItems: 0,
                maxItems: MAX_IMAGES_PER_PRODUCT,
                items: { type: 'string', pattern: UUID_PATTERN },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const product = await prisma.catalogProduct.findFirst({
          where: { id: request.params.id, tenantId },
          select: { id: true },
        });
        if (!product) {
          return reply.code(404).send({ error: 'not_found' });
        }

        const images = await prisma.productImage.findMany({
          where: { productId: product.id, tenantId },
        });
        const byId = new Map(images.map((img) => [img.id, img]));
        if (
          request.body.imageIds.length !== images.length ||
          new Set(request.body.imageIds).size !== request.body.imageIds.length ||
          request.body.imageIds.some((id) => !byId.has(id))
        ) {
          return reply.code(400).send({
            error: 'invalid_image_order',
            message: 'La lista tiene que incluir exactamente todas las imágenes del producto.',
          });
        }

        try {
          await prisma.$transaction(
            request.body.imageIds.map((imageId, index) =>
              prisma.productImage.update({
                where: { id: imageId },
                data: { position: index },
              }),
            ),
          );
          const ordered = await prisma.productImage.findMany({
            where: { productId: product.id, tenantId },
            orderBy: [{ position: 'asc' }, { id: 'asc' }],
          });
          return { images: ordered.map(serializeImage) };
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    scoped.delete<{ Params: { id: string } }>(
      '/store/images/:id',
      { schema: { params: idParamsSchema } },
      async (request, reply) => {
        const tenantId = requireTenant(request, reply);
        if (!tenantId) return;

        const image = await prisma.productImage.findFirst({
          where: { id: request.params.id, tenantId },
        });
        if (!image) {
          return reply.code(404).send({ error: 'not_found' });
        }

        try {
          await getMediaStorage().delete(image.storageKey);
          await prisma.productImage.delete({ where: { id: image.id } });
          return reply.code(204).send();
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );
  });
}
