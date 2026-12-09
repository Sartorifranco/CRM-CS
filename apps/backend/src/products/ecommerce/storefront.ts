import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decryptSecret } from '../../lib/secrets';
import { prisma } from '../../db/prisma';
import { recordAudit } from '../../lib/audit-log';
import {
  createCheckoutPreference,
  getPayment,
  MercadoPagoError,
  type FetchLike,
} from '../../lib/mercadopago';
import { hasProductAccess } from '../../platform/products';
import { publicAppUrl } from '../../lib/system-mailer';
import { attributesFromJson, mediaUrl } from './serialize';
import {
  cancelOrderInTransaction,
  createStatusChangedEvent,
  getOrderPaymentFetch,
  syncOrderPayment,
} from './order-payment';
import {
  enqueueOrderNotification,
  enqueueOrderNotificationDetailed,
  isOrderNotifyEvent,
  type OrderNotifyEvent,
} from './order-notifications';
import type { OrderStatus, ShippingMethod } from '@prisma/client';

const MAX_CART_ITEMS = 50;
const MAX_QUANTITY_PER_LINE = 10;
const PRODUCTS_PAGE_SIZE = 24;
const ORDER_TTL_MS = 60 * 60 * 1000;
const PAYMENT_SYNC_MIN_INTERVAL_MS = 10_000;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type ShippingAddress = {
  street: string;
  city: string;
  province: string;
  postalCode: string;
  notes?: string;
};

function money(value: Prisma.Decimal | number): number {
  return typeof value === 'number' ? value : Number(value);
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

function variantLabel(attributes: Record<string, string>): string {
  const parts = Object.values(attributes).map((v) => v.trim()).filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Único';
}

function maxQuantity(stock: number): number {
  return Math.max(0, Math.min(stock, MAX_QUANTITY_PER_LINE));
}

async function resolvePublishedStore(slug: string) {
  const store = await prisma.store.findUnique({
    where: { slug },
    include: {
      tenant: { select: { id: true, suspended: true } },
    },
  });
  if (!store || store.status !== 'published' || store.tenant.suspended) {
    return null;
  }
  const allowed = await hasProductAccess(store.tenantId, 'ecommerce');
  if (!allowed) return null;
  return store;
}

async function paymentsEnabled(tenantId: string): Promise<boolean> {
  const row = await prisma.paymentIntegration.findUnique({
    where: { tenantId },
    select: { id: true },
  });
  return row !== null;
}

type QuoteLine = {
  variantId: string;
  productName: string;
  productSlug: string;
  variantLabel: string;
  imageUrl: string | null;
  unitPrice: number;
  quantity: number;
  maxQuantity: number;
  available: boolean;
  lineTotal: number;
  sku: string;
  compareAtPrice: number | null;
};

async function quoteCart(
  tenantId: string,
  rawItems: { variantId: string; quantity: number }[],
): Promise<QuoteLine[]> {
  const byVariant = new Map<string, number>();
  for (const item of rawItems.slice(0, MAX_CART_ITEMS)) {
    if (typeof item.variantId !== 'string' || !item.variantId) continue;
    const qty = Number(item.quantity);
    if (!Number.isInteger(qty) || qty < 1) continue;
    byVariant.set(item.variantId, (byVariant.get(item.variantId) ?? 0) + qty);
  }
  if (byVariant.size === 0) return [];

  const variants = await prisma.productVariant.findMany({
    where: {
      tenantId,
      id: { in: [...byVariant.keys()] },
      product: { status: 'active', tenantId },
    },
    include: {
      product: {
        select: {
          name: true,
          slug: true,
          images: {
            orderBy: [{ position: 'asc' }, { id: 'asc' }],
            take: 1,
            select: { storageKey: true },
          },
        },
      },
    },
  });

  const lines: QuoteLine[] = [];
  for (const variant of variants) {
    const requested = byVariant.get(variant.id) ?? 0;
    const maxQty = maxQuantity(variant.stock);
    const quantity = Math.min(requested, maxQty);
    const unitPrice = money(variant.price);
    const attrs = attributesFromJson(variant.attributes);
    const image = variant.product.images[0];
    lines.push({
      variantId: variant.id,
      productName: variant.product.name,
      productSlug: variant.product.slug,
      variantLabel: variantLabel(attrs),
      imageUrl: image ? mediaUrl(image.storageKey) : null,
      unitPrice,
      quantity,
      maxQuantity: maxQty,
      available: maxQty > 0 && quantity > 0,
      lineTotal: Number((unitPrice * quantity).toFixed(2)),
      sku: variant.sku,
      compareAtPrice: variant.compareAtPrice === null ? null : money(variant.compareAtPrice),
    });
  }
  return lines;
}

function parseShippingAddress(raw: unknown): ShippingAddress | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const street = typeof r.street === 'string' ? r.street.trim() : '';
  const city = typeof r.city === 'string' ? r.city.trim() : '';
  const province = typeof r.province === 'string' ? r.province.trim() : '';
  const postalCode = typeof r.postalCode === 'string' ? r.postalCode.trim() : '';
  if (!street || !city || !province || !postalCode) return null;
  const notes = typeof r.notes === 'string' ? r.notes.trim() : undefined;
  return { street, city, province, postalCode, ...(notes ? { notes } : {}) };
}

function notificationUrlForStore(storeId: string): string | undefined {
  const base = publicAppUrl();
  if (!base.startsWith('https://')) return undefined;
  return `${base}/api/public/mp/webhook/${storeId}`;
}

type PanelOrderEvent = {
  id: string;
  type: string;
  status: string | null;
  notifyEvent: string | null;
  channel: string | null;
  message: string | null;
  createdAt: Date;
  actor?: { name: string } | null;
};

function serializePanelOrder(order: {
  id: string;
  number: number;
  status: string;
  createdAt: Date;
  paidAt: Date | null;
  preparingAt?: Date | null;
  shippedAt?: Date | null;
  readyAt?: Date | null;
  deliveredAt?: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  trackingCode?: string | null;
  trackingUrl?: string | null;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string;
  shippingMethod: string;
  shippingAddress: Prisma.JsonValue | null;
  subtotal: Prisma.Decimal;
  shippingCost: Prisma.Decimal;
  total: Prisma.Decimal;
  currency: string;
  mpPaymentId: string | null;
  contactId: string | null;
  items: {
    productName: string;
    variantLabel: string;
    sku: string;
    quantity: number;
    unitPrice: Prisma.Decimal;
    lineTotal: Prisma.Decimal;
    variantId: string | null;
  }[];
  events?: PanelOrderEvent[];
}) {
  return {
    id: order.id,
    number: order.number,
    status: order.status,
    createdAt: order.createdAt.toISOString(),
    paidAt: order.paidAt?.toISOString() ?? null,
    preparingAt: order.preparingAt?.toISOString() ?? null,
    shippedAt: order.shippedAt?.toISOString() ?? null,
    readyAt: order.readyAt?.toISOString() ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    cancelReason: order.cancelReason,
    trackingCode: order.trackingCode ?? null,
    trackingUrl: order.trackingUrl ?? null,
    buyerName: order.buyerName,
    buyerEmail: order.buyerEmail,
    buyerPhone: order.buyerPhone,
    shippingMethod: order.shippingMethod,
    shippingAddress: order.shippingAddress,
    items: order.items.map((item) => ({
      productName: item.productName,
      variantLabel: item.variantLabel,
      sku: item.sku,
      quantity: item.quantity,
      unitPrice: money(item.unitPrice),
      lineTotal: money(item.lineTotal),
      variantId: item.variantId,
    })),
    subtotal: money(order.subtotal),
    shippingCost: money(order.shippingCost),
    total: money(order.total),
    currency: order.currency,
    mpPaymentId: order.mpPaymentId,
    contactId: order.contactId,
    events: (order.events ?? []).map((event) => ({
      id: event.id,
      type: event.type,
      status: event.status,
      notifyEvent: event.notifyEvent,
      channel: event.channel,
      message: event.message,
      actorName: event.actor?.name ?? null,
      createdAt: event.createdAt.toISOString(),
    })),
  };
}

const PANEL_STATUS_TARGETS = ['preparing', 'shipped', 'ready_for_pickup', 'delivered'] as const;
type PanelStatusTarget = (typeof PANEL_STATUS_TARGETS)[number];

function flowRank(method: ShippingMethod, status: OrderStatus): number | null {
  if (method === 'shipping') {
    const order: OrderStatus[] = ['paid', 'preparing', 'shipped', 'delivered'];
    const idx = order.indexOf(status);
    return idx >= 0 ? idx : null;
  }
  const order: OrderStatus[] = ['paid', 'preparing', 'ready_for_pickup', 'delivered'];
  const idx = order.indexOf(status);
  return idx >= 0 ? idx : null;
}

function isValidStatusTransition(
  method: ShippingMethod,
  from: OrderStatus,
  to: PanelStatusTarget,
): { ok: true } | { ok: false; message: string } {
  if (from === 'pending_payment' || from === 'cancelled' || from === 'delivered') {
    return {
      ok: false,
      message:
        from === 'pending_payment'
          ? 'El pedido todavía no está pago.'
          : from === 'cancelled'
            ? 'El pedido está cancelado y no se puede avanzar.'
            : 'El pedido ya fue entregado.',
    };
  }

  if (to === 'shipped' && method !== 'shipping') {
    return {
      ok: false,
      message: 'Solo los pedidos con envío pueden marcarse como enviados.',
    };
  }
  if (to === 'ready_for_pickup' && method !== 'pickup') {
    return {
      ok: false,
      message: 'Solo los pedidos con retiro pueden marcarse como listos para retirar.',
    };
  }

  const fromRank = flowRank(method, from);
  const toRank = flowRank(method, to);
  if (fromRank === null || toRank === null || toRank <= fromRank) {
    return {
      ok: false,
      message: `No se puede pasar de ${from} a ${to} en este pedido.`,
    };
  }
  return { ok: true };
}

function timestampFieldForStatus(
  status: PanelStatusTarget,
): 'preparingAt' | 'shippedAt' | 'readyAt' | 'deliveredAt' {
  switch (status) {
    case 'preparing':
      return 'preparingAt';
    case 'shipped':
      return 'shippedAt';
    case 'ready_for_pickup':
      return 'readyAt';
    case 'delivered':
      return 'deliveredAt';
  }
}

function notifyEventForStatus(status: OrderStatus): OrderNotifyEvent | null {
  if (isOrderNotifyEvent(status)) return status;
  return null;
}

function canResendNotifyEvent(
  order: { status: OrderStatus; paidAt: Date | null },
  event: OrderNotifyEvent,
): boolean {
  if (event === 'paid') {
    return order.paidAt !== null;
  }
  return order.status === event;
}

async function loadPanelOrder(tenantId: string, orderId: string) {
  return prisma.order.findFirst({
    where: { id: orderId, tenantId },
    include: {
      items: { orderBy: { id: 'asc' } },
      events: {
        orderBy: { createdAt: 'asc' },
        include: { actor: { select: { name: true } } },
      },
    },
  });
}

export interface StorefrontRouteOptions {
  mercadoPagoFetch?: FetchLike;
}

export async function registerPublicStorefrontRoutes(
  app: FastifyInstance,
  options: StorefrontRouteOptions = {},
): Promise<void> {
  const mpFetch = (): FetchLike => options.mercadoPagoFetch ?? getOrderPaymentFetch();

  app.get<{ Params: { slug: string } }>(
    '/public/stores/:slug',
    async (request, reply) => {
      try {
        const store = await resolvePublishedStore(request.params.slug);
        if (!store) {
          return reply.code(404).send({ error: 'store_not_found' });
        }

        const categories = await prisma.productCategory.findMany({
          where: {
            tenantId: store.tenantId,
            products: { some: { status: 'active' } },
          },
          orderBy: [{ position: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true },
        });

        return {
          name: store.name,
          slug: store.slug,
          currency: store.currency,
          contactEmail: store.contactEmail,
          contactPhone: store.contactPhone,
          pickupEnabled: store.pickupEnabled,
          pickupAddress: store.pickupAddress,
          shippingEnabled: store.shippingEnabled,
          shippingCost: money(store.shippingCost),
          categories,
          paymentsEnabled: await paymentsEnabled(store.tenantId),
        };
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  app.get<{
    Params: { slug: string };
    Querystring: { categoryId?: string; search?: string; page?: string };
  }>('/public/stores/:slug/products', async (request, reply) => {
    try {
      const store = await resolvePublishedStore(request.params.slug);
      if (!store) {
        return reply.code(404).send({ error: 'store_not_found' });
      }

      const pageRaw = Number(request.query.page ?? 1);
      const page = Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
      const where: Prisma.CatalogProductWhereInput = {
        tenantId: store.tenantId,
        status: 'active',
      };
      if (request.query.categoryId) {
        where.categoryId = request.query.categoryId;
      }
      const search = request.query.search?.trim();
      if (search) {
        where.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
        ];
      }

      const [total, products] = await Promise.all([
        prisma.catalogProduct.count({ where }),
        prisma.catalogProduct.findMany({
          where,
          orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
          skip: (page - 1) * PRODUCTS_PAGE_SIZE,
          take: PRODUCTS_PAGE_SIZE,
          select: {
            id: true,
            name: true,
            slug: true,
            variants: {
              select: { price: true, compareAtPrice: true, stock: true },
              orderBy: [{ position: 'asc' }, { id: 'asc' }],
            },
            images: {
              orderBy: [{ position: 'asc' }, { id: 'asc' }],
              take: 1,
              select: { storageKey: true },
            },
          },
        }),
      ]);

      return {
        products: products.map((p) => {
          const prices = p.variants.map((v) => money(v.price));
          const priceFrom = prices.length ? Math.min(...prices) : 0;
          const priceTo = prices.length ? Math.max(...prices) : 0;
          const fromVariant = p.variants.find((v) => money(v.price) === priceFrom);
          return {
            id: p.id,
            name: p.name,
            slug: p.slug,
            priceFrom,
            priceTo,
            compareAtPrice:
              fromVariant?.compareAtPrice === null || fromVariant?.compareAtPrice === undefined
                ? null
                : money(fromVariant.compareAtPrice),
            imageUrl: p.images[0] ? mediaUrl(p.images[0].storageKey) : null,
            available: p.variants.some((v) => v.stock > 0),
          };
        }),
        total,
        page,
        pageSize: PRODUCTS_PAGE_SIZE,
      };
    } catch (error) {
      if (sendDataError(error, reply)) return;
      throw error;
    }
  });

  app.get<{ Params: { slug: string; productSlug: string } }>(
    '/public/stores/:slug/products/:productSlug',
    async (request, reply) => {
      try {
        const store = await resolvePublishedStore(request.params.slug);
        if (!store) {
          return reply.code(404).send({ error: 'store_not_found' });
        }

        const product = await prisma.catalogProduct.findFirst({
          where: {
            tenantId: store.tenantId,
            slug: request.params.productSlug,
            status: 'active',
          },
          include: {
            category: { select: { id: true, name: true } },
            images: { orderBy: [{ position: 'asc' }, { id: 'asc' }] },
            variants: { orderBy: [{ position: 'asc' }, { id: 'asc' }] },
          },
        });
        if (!product) {
          return reply.code(404).send({ error: 'not_found' });
        }

        return {
          id: product.id,
          name: product.name,
          slug: product.slug,
          description: product.description,
          category: product.category
            ? { id: product.category.id, name: product.category.name }
            : null,
          images: product.images.map((img) => mediaUrl(img.storageKey)),
          variants: product.variants.map((v) => ({
            id: v.id,
            attributes: attributesFromJson(v.attributes),
            price: money(v.price),
            compareAtPrice: v.compareAtPrice === null ? null : money(v.compareAtPrice),
            available: v.stock > 0,
            maxQuantity: maxQuantity(v.stock),
          })),
        };
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  app.post<{
    Params: { slug: string };
    Body: { items?: { variantId: string; quantity: number }[] };
  }>(
    '/public/stores/:slug/cart/quote',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              maxItems: MAX_CART_ITEMS,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['variantId', 'quantity'],
                properties: {
                  variantId: { type: 'string', minLength: 1, maxLength: 40 },
                  quantity: { type: 'integer', minimum: 1, maximum: 999 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const store = await resolvePublishedStore(request.params.slug);
        if (!store) {
          return reply.code(404).send({ error: 'store_not_found' });
        }
        const lines = await quoteCart(store.tenantId, request.body.items ?? []);
        const subtotal = Number(
          lines.reduce((sum, line) => sum + line.lineTotal, 0).toFixed(2),
        );
        return {
          items: lines.map(({ sku: _sku, compareAtPrice: _c, ...rest }) => rest),
          subtotal,
        };
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  app.post<{
    Params: { slug: string };
    Body: {
      items: { variantId: string; quantity: number }[];
      buyer: { name: string; email: string; phone: string };
      shippingMethod: 'pickup' | 'shipping';
      shippingAddress?: ShippingAddress;
    };
  }>(
    '/public/stores/:slug/checkout',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['items', 'buyer', 'shippingMethod'],
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_CART_ITEMS,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['variantId', 'quantity'],
                properties: {
                  variantId: { type: 'string', minLength: 1, maxLength: 40 },
                  quantity: { type: 'integer', minimum: 1, maximum: 999 },
                },
              },
            },
            buyer: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'email', 'phone'],
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 120 },
                email: { type: 'string', minLength: 3, maxLength: 254 },
                phone: { type: 'string', minLength: 1, maxLength: 40 },
              },
            },
            shippingMethod: { type: 'string', enum: ['pickup', 'shipping'] },
            shippingAddress: {
              type: 'object',
              additionalProperties: false,
              properties: {
                street: { type: 'string', maxLength: 200 },
                city: { type: 'string', maxLength: 100 },
                province: { type: 'string', maxLength: 100 },
                postalCode: { type: 'string', maxLength: 20 },
                notes: { type: 'string', maxLength: 500 },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const store = await resolvePublishedStore(request.params.slug);
        if (!store) {
          return reply.code(404).send({ error: 'store_not_found' });
        }

        const buyerName = request.body.buyer.name.trim();
        const buyerEmail = request.body.buyer.email.trim().toLowerCase();
        const buyerPhone = request.body.buyer.phone.trim();
        if (!buyerName || !EMAIL_PATTERN.test(buyerEmail) || !buyerPhone) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        const shippingMethod = request.body.shippingMethod;
        if (shippingMethod === 'pickup' && !store.pickupEnabled) {
          return reply.code(400).send({ error: 'shipping_not_available' });
        }
        if (shippingMethod === 'shipping' && !store.shippingEnabled) {
          return reply.code(400).send({ error: 'shipping_not_available' });
        }

        let shippingAddress: ShippingAddress | null = null;
        if (shippingMethod === 'shipping') {
          shippingAddress = parseShippingAddress(request.body.shippingAddress);
          if (!shippingAddress) {
            return reply.code(400).send({ error: 'invalid_body' });
          }
        }

        const integration = await prisma.paymentIntegration.findUnique({
          where: { tenantId: store.tenantId },
          select: { accessToken: true },
        });
        if (!integration) {
          return reply.code(409).send({ error: 'payments_not_configured' });
        }

        // Agrupar cantidades por variante (precios siempre desde la base).
        const qtyByVariant = new Map<string, number>();
        for (const item of request.body.items) {
          if (typeof item.variantId !== 'string' || !item.variantId) {
            return reply.code(400).send({ error: 'invalid_body' });
          }
          if (!Number.isInteger(item.quantity) || item.quantity < 1) {
            return reply.code(400).send({ error: 'invalid_body' });
          }
          qtyByVariant.set(
            item.variantId,
            (qtyByVariant.get(item.variantId) ?? 0) + item.quantity,
          );
        }
        if (qtyByVariant.size === 0 || qtyByVariant.size > MAX_CART_ITEMS) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        const quoted = await quoteCart(
          store.tenantId,
          [...qtyByVariant.entries()].map(([variantId, quantity]) => ({ variantId, quantity })),
        );
        const quotedById = new Map(quoted.map((l) => [l.variantId, l]));
        const outOfStock: string[] = [];
        const checkoutLines: QuoteLine[] = [];
        for (const [variantId, quantity] of qtyByVariant) {
          const base = quotedById.get(variantId);
          // maxQuantity = min(stock, 10): si piden más, no hay stock suficiente para checkout.
          if (!base || quantity > base.maxQuantity || base.maxQuantity < 1) {
            outOfStock.push(variantId);
            continue;
          }
          checkoutLines.push({
            ...base,
            quantity,
            lineTotal: Number((base.unitPrice * quantity).toFixed(2)),
          });
        }
        if (outOfStock.length > 0) {
          return reply.code(409).send({ error: 'out_of_stock', items: outOfStock });
        }

        const subtotal = Number(
          checkoutLines.reduce((sum, l) => sum + l.lineTotal, 0).toFixed(2),
        );
        const shippingCost =
          shippingMethod === 'shipping' ? money(store.shippingCost) : 0;
        const total = Number((subtotal + shippingCost).toFixed(2));
        if (total <= 0) {
          return reply.code(400).send({ error: 'invalid_body' });
        }

        // Los datos del comprador no están verificados: quedan solo en el pedido y
        // nunca crean ni modifican contactos del CRM.
        const publicToken = randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + ORDER_TTL_MS);

        let order: {
          id: string;
          number: number;
          publicToken: string;
          currency: string;
        };

        try {
          order = await prisma.$transaction(async (tx) => {
            // Bloquea la fila de la tienda para asignar el correlativo sin carreras.
            await tx.store.update({
              where: { id: store.id },
              data: { updatedAt: new Date() },
            });

            const last = await tx.order.findFirst({
              where: { storeId: store.id },
              orderBy: { number: 'desc' },
              select: { number: true },
            });
            const number = (last?.number ?? 0) + 1;

            for (const line of checkoutLines) {
              const updated = await tx.productVariant.updateMany({
                where: {
                  id: line.variantId,
                  tenantId: store.tenantId,
                  stock: { gte: line.quantity },
                },
                data: { stock: { decrement: line.quantity } },
              });
              if (updated.count !== 1) {
                throw Object.assign(new Error('out_of_stock'), {
                  code: 'out_of_stock',
                  variantId: line.variantId,
                });
              }
              const after = await tx.productVariant.findUniqueOrThrow({
                where: { id: line.variantId },
                select: { stock: true },
              });
              await tx.stockMovement.create({
                data: {
                  tenantId: store.tenantId,
                  variantId: line.variantId,
                  delta: -line.quantity,
                  stockAfter: after.stock,
                  reason: 'sale',
                  note: `Pedido #${number}`,
                },
              });
            }

            const created = await tx.order.create({
              data: {
                tenantId: store.tenantId,
                storeId: store.id,
                number,
                publicToken,
                status: 'pending_payment',
                buyerName,
                buyerEmail,
                buyerPhone,
                shippingMethod,
                shippingAddress: shippingAddress
                  ? (shippingAddress as Prisma.InputJsonValue)
                  : Prisma.JsonNull,
                subtotal,
                shippingCost,
                total,
                currency: store.currency,
                expiresAt,
                items: {
                  create: checkoutLines.map((line) => ({
                    tenantId: store.tenantId,
                    variantId: line.variantId,
                    productName: line.productName,
                    variantLabel: line.variantLabel,
                    sku: line.sku,
                    unitPrice: line.unitPrice,
                    quantity: line.quantity,
                    lineTotal: line.lineTotal,
                  })),
                },
              },
              select: { id: true, number: true, publicToken: true, currency: true },
            });
            return created;
          });
        } catch (error) {
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            (error as { code: string }).code === 'out_of_stock'
          ) {
            const variantId = (error as { variantId?: string }).variantId;
            return reply.code(409).send({
              error: 'out_of_stock',
              items: variantId ? [variantId] : [...qtyByVariant.keys()],
            });
          }
          throw error;
        }

        const backUrl = `${publicAppUrl()}/t/${store.slug}/pedido/${order.publicToken}`;
        const mpItems = checkoutLines.map((line) => ({
          title: `${line.productName} — ${line.variantLabel}`,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
        }));
        if (shippingCost > 0) {
          mpItems.push({
            title: 'Envío',
            quantity: 1,
            unitPrice: shippingCost,
          });
        }

        try {
          const preference = await createCheckoutPreference(
            {
              accessToken: decryptSecret(integration.accessToken),
              currency: order.currency,
              items: mpItems,
              externalReference: order.id,
              payer: { name: buyerName, email: buyerEmail },
              backUrl,
              notificationUrl: notificationUrlForStore(store.id),
              expiresAt,
            },
            mpFetch(),
          );

          await prisma.order.update({
            where: { id: order.id },
            data: {
              mpPreferenceId: preference.id,
              paymentUrl: preference.url,
            },
          });

          await recordAudit({
            tenantId: store.tenantId,
            action: 'order.created',
            entityType: 'order',
            entityId: order.id,
            metadata: { number: order.number, total, publicToken: order.publicToken },
          });

          return reply.code(201).send({
            orderNumber: order.number,
            publicToken: order.publicToken,
            paymentUrl: preference.url,
          });
        } catch (error) {
          // MP falló: cancelar y devolver stock
          await prisma.$transaction(async (tx) => {
            const result = await cancelOrderInTransaction(
              tx,
              order.id,
              store.tenantId,
              'payment_provider_error',
            );
            if (result.ok) {
              // already cancelled with stock restore
            }
          });
          console.error(
            'checkout: Mercado Pago falló',
            error instanceof MercadoPagoError ? error.message : error,
          );
          return reply.code(502).send({ error: 'payment_provider_error' });
        }
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  app.get<{ Params: { publicToken: string } }>(
    '/public/orders/:publicToken',
    async (request, reply) => {
      try {
        const order = await prisma.order.findUnique({
          where: { publicToken: request.params.publicToken },
          include: {
            items: { orderBy: { id: 'asc' } },
            store: {
              select: {
                name: true,
                slug: true,
                contactEmail: true,
                contactPhone: true,
                pickupAddress: true,
                status: true,
                tenantId: true,
                tenant: { select: { suspended: true } },
              },
            },
          },
        });
        if (!order) {
          return reply.code(404).send({ error: 'not_found' });
        }
        if (
          order.store.status !== 'published' ||
          order.store.tenant.suspended ||
          !(await hasProductAccess(order.store.tenantId, 'ecommerce'))
        ) {
          return reply.code(404).send({ error: 'not_found' });
        }

        if (order.status === 'pending_payment') {
          const last = order.lastPaymentSyncAt?.getTime() ?? 0;
          if (Date.now() - last > PAYMENT_SYNC_MIN_INTERVAL_MS) {
            await syncOrderPayment(order.id, mpFetch());
          }
        }

        const fresh = await prisma.order.findUniqueOrThrow({
          where: { id: order.id },
          include: {
            items: { orderBy: { id: 'asc' } },
            store: {
              select: {
                name: true,
                slug: true,
                contactEmail: true,
                contactPhone: true,
                pickupAddress: true,
              },
            },
          },
        });

        return {
          number: fresh.number,
          status: fresh.status,
          createdAt: fresh.createdAt.toISOString(),
          buyerName: fresh.buyerName,
          shippingMethod: fresh.shippingMethod,
          shippingAddress: fresh.shippingAddress,
          trackingCode: fresh.trackingCode,
          trackingUrl: fresh.trackingUrl,
          paidAt: fresh.paidAt?.toISOString() ?? null,
          preparingAt: fresh.preparingAt?.toISOString() ?? null,
          shippedAt: fresh.shippedAt?.toISOString() ?? null,
          readyAt: fresh.readyAt?.toISOString() ?? null,
          deliveredAt: fresh.deliveredAt?.toISOString() ?? null,
          cancelledAt: fresh.cancelledAt?.toISOString() ?? null,
          items: fresh.items.map((item) => ({
            productName: item.productName,
            variantLabel: item.variantLabel,
            quantity: item.quantity,
            unitPrice: money(item.unitPrice),
            lineTotal: money(item.lineTotal),
          })),
          subtotal: money(fresh.subtotal),
          shippingCost: money(fresh.shippingCost),
          total: money(fresh.total),
          currency: fresh.currency,
          ...(fresh.status === 'pending_payment' && fresh.paymentUrl
            ? { paymentUrl: fresh.paymentUrl }
            : {}),
          store: {
            name: fresh.store.name,
            slug: fresh.store.slug,
            contactEmail: fresh.store.contactEmail,
            contactPhone: fresh.store.contactPhone,
            pickupAddress: fresh.store.pickupAddress,
          },
        };
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  app.post<{ Params: { storeId: string } }>(
    '/public/mp/webhook/:storeId',
    async (request, reply) => {
      try {
        const store = await prisma.store.findUnique({
          where: { id: request.params.storeId },
          select: { id: true, tenantId: true },
        });
        if (!store) {
          return reply.code(200).send({ ok: true });
        }

        const integration = await prisma.paymentIntegration.findUnique({
          where: { tenantId: store.tenantId },
          select: { accessToken: true },
        });
        if (!integration) {
          return reply.code(200).send({ ok: true });
        }

        const paymentId = extractPaymentId(request);
        if (!paymentId) {
          return reply.code(200).send({ ok: true });
        }

        const payment = await getPayment(decryptSecret(integration.accessToken), paymentId, mpFetch());
        if (!payment.externalReference) {
          return reply.code(200).send({ ok: true });
        }

        const order = await prisma.order.findFirst({
          where: {
            id: payment.externalReference,
            storeId: store.id,
          },
          select: { id: true },
        });
        if (!order) {
          return reply.code(200).send({ ok: true });
        }

        await syncOrderPayment(order.id, mpFetch());
      } catch (error) {
        console.error(
          'webhook MP tienda',
          error instanceof Error ? error.message : error,
        );
      }
      return reply.code(200).send({ ok: true });
    },
  );
}

function extractPaymentId(request: FastifyRequest): string | null {
  const query = request.query as Record<string, unknown>;
  const body = (typeof request.body === 'object' && request.body !== null
    ? request.body
    : {}) as Record<string, unknown>;

  const fromQueryId = query.id ?? query['data.id'];
  if (typeof fromQueryId === 'string' && fromQueryId.trim()) return fromQueryId.trim();
  if (typeof fromQueryId === 'number') return String(fromQueryId);

  const data = body.data;
  if (typeof data === 'object' && data !== null) {
    const id = (data as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim()) return id.trim();
    if (typeof id === 'number') return String(id);
  }
  if (typeof body.id === 'string' && body.id.trim()) return body.id.trim();
  if (typeof body.id === 'number') return String(body.id);
  return null;
}

const ORDER_ID_PARAM = {
  type: 'object',
  required: ['id'],
  properties: {
    id: {
      type: 'string',
      pattern:
        '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    },
  },
} as const;

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Rutas del panel de pedidos (requieren requireProduct ecommerce). */
export function registerStoreOrderRoutes(scoped: FastifyInstance): void {
  scoped.get<{
    Querystring: { status?: string; search?: string; limit?: number };
  }>(
    '/store/orders',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: {
              type: 'string',
              enum: [
                'pending_payment',
                'paid',
                'preparing',
                'ready_for_pickup',
                'shipped',
                'delivered',
                'cancelled',
              ],
            },
            search: { type: 'string', maxLength: 120 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const limit = request.query.limit ?? 100;
        const where: Prisma.OrderWhereInput = { tenantId };
        if (request.query.status) {
          where.status = request.query.status as Prisma.EnumOrderStatusFilter['equals'];
        }
        const search = request.query.search?.trim();
        if (search) {
          const asNumber = Number(search);
          where.OR = [
            { buyerName: { contains: search, mode: 'insensitive' } },
            { buyerEmail: { contains: search, mode: 'insensitive' } },
            ...(Number.isInteger(asNumber) ? [{ number: asNumber }] : []),
          ];
        }

        const orders = await prisma.order.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          take: limit,
          include: {
            _count: { select: { items: true } },
          },
        });

        return {
          orders: orders.map((o) => ({
            id: o.id,
            number: o.number,
            status: o.status,
            createdAt: o.createdAt.toISOString(),
            buyerName: o.buyerName,
            buyerEmail: o.buyerEmail,
            total: money(o.total),
            currency: o.currency,
            itemCount: o._count.items,
            shippingMethod: o.shippingMethod,
          })),
        };
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  scoped.get<{ Params: { id: string } }>(
    '/store/orders/:id',
    {
      schema: { params: ORDER_ID_PARAM },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const order = await loadPanelOrder(tenantId, request.params.id);
        if (!order) {
          return reply.code(404).send({ error: 'not_found' });
        }
        return serializePanelOrder(order);
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  scoped.post<{
    Params: { id: string };
    Body: {
      status: PanelStatusTarget;
      trackingCode?: string;
      trackingUrl?: string;
      note?: string;
    };
  }>(
    '/store/orders/:id/status',
    {
      schema: {
        params: ORDER_ID_PARAM,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: {
            status: { type: 'string', enum: [...PANEL_STATUS_TARGETS] },
            trackingCode: { type: 'string', maxLength: 100 },
            trackingUrl: { type: 'string', maxLength: 500 },
            note: { type: 'string', maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const target = request.body.status;
      const note = request.body.note?.trim() || null;
      let trackingCode =
        request.body.trackingCode === undefined
          ? undefined
          : request.body.trackingCode.trim() || null;
      let trackingUrl =
        request.body.trackingUrl === undefined
          ? undefined
          : request.body.trackingUrl.trim() || null;

      if (target !== 'shipped') {
        if (trackingCode !== undefined || trackingUrl !== undefined) {
          return reply.code(409).send({
            error: 'invalid_transition',
            message: 'El seguimiento solo se puede cargar al marcar el pedido como enviado.',
          });
        }
        trackingCode = undefined;
        trackingUrl = undefined;
      } else if (trackingUrl && !isHttpsUrl(trackingUrl)) {
        return reply.code(400).send({
          error: 'invalid_body',
          message: 'El link de seguimiento tiene que ser una URL https://.',
        });
      }

      try {
        const existing = await prisma.order.findFirst({
          where: { id: request.params.id, tenantId },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }

        const transition = isValidStatusTransition(
          existing.shippingMethod,
          existing.status,
          target,
        );
        if (!transition.ok) {
          return reply.code(409).send({
            error: 'invalid_transition',
            message: transition.message,
          });
        }

        const now = new Date();
        const tsField = timestampFieldForStatus(target);
        const fromStatus = existing.status;

        const updatedCount = await prisma.$transaction(async (tx) => {
          const data: Prisma.OrderUpdateManyMutationInput = {
            status: target,
            [tsField]: now,
          };
          if (target === 'shipped') {
            if (trackingCode !== undefined) data.trackingCode = trackingCode;
            if (trackingUrl !== undefined) data.trackingUrl = trackingUrl;
          }

          const result = await tx.order.updateMany({
            where: { id: existing.id, tenantId, status: fromStatus },
            data,
          });
          if (result.count === 0) return 0;

          await createStatusChangedEvent(tx, {
            tenantId,
            orderId: existing.id,
            status: target,
            actorUserId: request.user.userId,
            message: note,
          });
          return result.count;
        });

        if (updatedCount === 0) {
          return reply.code(409).send({
            error: 'invalid_transition',
            message: 'El pedido cambió de estado. Refrescá e intentá de nuevo.',
          });
        }

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'order.status_changed',
          entityType: 'order',
          entityId: existing.id,
          metadata: { number: existing.number, from: fromStatus, to: target },
        });

        const notifyEvent = notifyEventForStatus(target);
        if (notifyEvent) {
          await enqueueOrderNotification(existing.id, notifyEvent);
        }

        const order = await loadPanelOrder(tenantId, existing.id);
        return serializePanelOrder(order!);
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  scoped.put<{
    Params: { id: string };
    Body: { trackingCode: string | null; trackingUrl: string | null };
  }>(
    '/store/orders/:id/tracking',
    {
      schema: {
        params: ORDER_ID_PARAM,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['trackingCode', 'trackingUrl'],
          properties: {
            trackingCode: { type: ['string', 'null'], maxLength: 100 },
            trackingUrl: { type: ['string', 'null'], maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const trackingCode =
        request.body.trackingCode === null ? null : request.body.trackingCode.trim() || null;
      const trackingUrl =
        request.body.trackingUrl === null ? null : request.body.trackingUrl.trim() || null;

      if (trackingUrl && !isHttpsUrl(trackingUrl)) {
        return reply.code(400).send({
          error: 'invalid_body',
          message: 'El link de seguimiento tiene que ser una URL https://.',
        });
      }

      try {
        const existing = await prisma.order.findFirst({
          where: { id: request.params.id, tenantId },
        });
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }
        if (
          existing.shippingMethod !== 'shipping' ||
          (existing.status !== 'shipped' && existing.status !== 'delivered')
        ) {
          return reply.code(409).send({
            error: 'invalid_transition',
            message:
              'Solo se puede editar el seguimiento de pedidos enviados o entregados con envío.',
          });
        }

        await prisma.order.update({
          where: { id: existing.id },
          data: { trackingCode, trackingUrl },
        });

        const order = await loadPanelOrder(tenantId, existing.id);
        return serializePanelOrder(order!);
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  scoped.post<{
    Params: { id: string };
    Body: { event: OrderNotifyEvent };
  }>(
    '/store/orders/:id/notify',
    {
      schema: {
        params: ORDER_ID_PARAM,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['event'],
          properties: {
            event: {
              type: 'string',
              enum: ['paid', 'shipped', 'ready_for_pickup', 'delivered', 'cancelled'],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const order = await prisma.order.findFirst({
          where: { id: request.params.id, tenantId },
          include: { store: { select: { notifyEmail: true, notifyWhatsApp: true } } },
        });
        if (!order) {
          return reply.code(404).send({ error: 'not_found' });
        }

        const event = request.body.event;
        if (!canResendNotifyEvent(order, event)) {
          return reply.code(409).send({
            error: 'invalid_transition',
            message: `No se puede reenviar el aviso "${event}" en el estado actual del pedido.`,
          });
        }

        if (!order.store.notifyEmail && !order.store.notifyWhatsApp) {
          return reply.code(409).send({ error: 'notifications_disabled' });
        }

        const { queued, failed } = await enqueueOrderNotificationDetailed(order.id, event, {
          resend: true,
        });
        if (queued.length === 0 && failed.length > 0) {
          return reply.code(503).send({
            error: 'queue_unavailable',
            message: 'No se pudo encolar el aviso. Probá de nuevo en unos minutos.',
          });
        }
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'order.notification_resent',
          entityType: 'order',
          entityId: order.id,
          metadata: { number: order.number, event, queued },
        });

        return { queued };
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );

  scoped.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/store/orders/:id/cancel',
    {
      schema: {
        params: ORDER_ID_PARAM,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            reason: { type: 'string', maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const result = await prisma.$transaction(async (tx) =>
          cancelOrderInTransaction(
            tx,
            request.params.id,
            tenantId,
            request.body?.reason?.trim() || null,
            { actorUserId: request.user.userId },
          ),
        );

        if (!result.ok) {
          if (result.error === 'not_found') {
            return reply.code(404).send({ error: 'not_found' });
          }
          return reply.code(409).send({
            error: 'invalid_status',
            message:
              'Solo se pueden cancelar pedidos pendientes de pago, pagados o en preparación.',
          });
        }

        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'order.cancelled',
          entityType: 'order',
          entityId: result.order.id,
          metadata: {
            number: result.order.number,
            wasPaid: result.wasPaid,
            reason: result.order.cancelReason,
            from: result.fromStatus,
          },
        });

        await enqueueOrderNotification(result.order.id, 'cancelled');

        const order = await loadPanelOrder(tenantId, result.order.id);
        const body = serializePanelOrder(order!);
        if (result.wasPaid) {
          return {
            ...body,
            message:
              'Pedido cancelado. El stock se devolvió, pero el dinero NO se reintegra automáticamente: hacé el reembolso desde Mercado Pago si corresponde.',
          };
        }
        return body;
      } catch (error) {
        if (sendDataError(error, reply)) return;
        throw error;
      }
    },
  );
}
