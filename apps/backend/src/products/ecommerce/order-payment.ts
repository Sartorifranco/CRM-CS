import { Prisma, type OrderStatus } from '@prisma/client';
import { decryptSecret } from '../../lib/secrets';
import { prisma } from '../../db/prisma';
import { recordAudit } from '../../lib/audit-log';
import {
  normalizeCurrency,
  searchPaymentsByExternalReference,
  type FetchLike,
  type MercadoPagoPaymentInfo,
} from '../../lib/mercadopago';
import { enqueueOrderNotification } from './order-notifications';

const AMOUNT_TOLERANCE = 0.01;
const PENDING_SYNC_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const PENDING_SYNC_BATCH = 50;

let defaultFetch: FetchLike = fetch;

/** Inyectable desde `buildApp` / tests. `null` vuelve a `fetch`. */
export function setOrderPaymentFetch(fetchImpl: FetchLike | null): void {
  defaultFetch = fetchImpl ?? fetch;
}

export function getOrderPaymentFetch(): FetchLike {
  return defaultFetch;
}

function money(value: Prisma.Decimal | number): number {
  return typeof value === 'number' ? value : Number(value);
}

function amountsMatch(a: number, b: number): boolean {
  return Math.abs(a - b) <= AMOUNT_TOLERANCE;
}

async function restoreStockForOrder(
  tx: Prisma.TransactionClient,
  order: {
    id: string;
    tenantId: string;
    number: number;
    items: { variantId: string | null; quantity: number }[];
  },
  reason: 'cancellation',
): Promise<void> {
  for (const item of order.items) {
    if (!item.variantId) continue;
    const variant = await tx.productVariant.findFirst({
      where: { id: item.variantId, tenantId: order.tenantId },
      select: { id: true, stock: true },
    });
    if (!variant) continue;
    const stockAfter = variant.stock + item.quantity;
    await tx.productVariant.update({
      where: { id: variant.id },
      data: { stock: stockAfter },
    });
    await tx.stockMovement.create({
      data: {
        tenantId: order.tenantId,
        variantId: variant.id,
        delta: item.quantity,
        stockAfter,
        reason,
        note: `Pedido #${order.number}`,
      },
    });
  }
}

/**
 * Descuenta stock sin exigir stock >= quantity (pago tardío tras vencimiento).
 */
async function deductStockAllowingNegative(
  tx: Prisma.TransactionClient,
  order: {
    tenantId: string;
    number: number;
    items: { variantId: string | null; quantity: number }[];
  },
): Promise<void> {
  for (const item of order.items) {
    if (!item.variantId) continue;
    const variant = await tx.productVariant.findFirst({
      where: { id: item.variantId, tenantId: order.tenantId },
      select: { id: true, stock: true },
    });
    if (!variant) continue;
    const stockAfter = variant.stock - item.quantity;
    await tx.productVariant.update({
      where: { id: variant.id },
      data: { stock: stockAfter },
    });
    await tx.stockMovement.create({
      data: {
        tenantId: order.tenantId,
        variantId: variant.id,
        delta: -item.quantity,
        stockAfter,
        reason: 'sale',
        note: `Pedido #${order.number}`,
      },
    });
  }
}

/** Solo acredita un pago aprobado que coincida en moneda e importe con el pedido. */
function pickApprovedPayment(
  payments: MercadoPagoPaymentInfo[],
  orderTotal: number,
  orderCurrency: string,
): MercadoPagoPaymentInfo | null {
  const currency = normalizeCurrency(orderCurrency);
  if (!currency) return null;
  for (const payment of payments) {
    if (
      payment.status === 'approved' &&
      payment.currencyId === currency &&
      amountsMatch(payment.transactionAmount, orderTotal)
    ) {
      return payment;
    }
  }
  return null;
}

export async function createStatusChangedEvent(
  tx: Prisma.TransactionClient,
  params: {
    tenantId: string;
    orderId: string;
    status: OrderStatus;
    actorUserId?: string | null;
    message?: string | null;
  },
): Promise<void> {
  await tx.orderEvent.create({
    data: {
      tenantId: params.tenantId,
      orderId: params.orderId,
      type: 'status_changed',
      status: params.status,
      message: params.message?.trim() ? params.message.trim().slice(0, 500) : null,
      actorUserId: params.actorUserId ?? null,
    },
  });
}

/**
 * Confirma el pago de un pedido consultando Mercado Pago (no confía en el navegador).
 * Idempotente: si ya está `paid`, no hace nada.
 */
export async function syncOrderPayment(
  orderId: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<'paid' | 'unchanged' | 'skipped'> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { select: { variantId: true, quantity: true } } },
  });
  if (!order) return 'skipped';

  await prisma.order.update({
    where: { id: order.id },
    data: { lastPaymentSyncAt: new Date() },
  });

  if (order.status === 'paid') {
    return 'unchanged';
  }
  if (
    order.status !== 'pending_payment' &&
    !(order.status === 'cancelled' && order.cancelReason === 'payment_expired')
  ) {
    return 'skipped';
  }

  const integration = await prisma.paymentIntegration.findUnique({
    where: { tenantId: order.tenantId },
    select: { accessToken: true },
  });
  if (!integration) return 'skipped';

  let payments: MercadoPagoPaymentInfo[];
  try {
    payments = await searchPaymentsByExternalReference(
      decryptSecret(integration.accessToken),
      order.id,
      fetchImpl,
    );
  } catch (error) {
    console.error(
      `syncOrderPayment: no se pudieron buscar pagos del pedido ${order.id}`,
      error instanceof Error ? error.message : error,
    );
    return 'skipped';
  }

  const approved = pickApprovedPayment(payments, money(order.total), order.currency);
  if (!approved) return 'unchanged';

  const wasExpiredCancellation =
    order.status === 'cancelled' && order.cancelReason === 'payment_expired';

  let transitioned = false;
  await prisma.$transaction(async (tx) => {
    const current = await tx.order.findUnique({ where: { id: order.id } });
    if (!current) return;
    if (current.status === 'paid') return;

    if (wasExpiredCancellation) {
      if (current.status !== 'cancelled' || current.cancelReason !== 'payment_expired') {
        return;
      }
      await deductStockAllowingNegative(tx, order);
    } else if (current.status !== 'pending_payment') {
      return;
    }

    const updated = await tx.order.updateMany({
      where: {
        id: order.id,
        status: wasExpiredCancellation ? 'cancelled' : 'pending_payment',
        ...(wasExpiredCancellation ? { cancelReason: 'payment_expired' } : {}),
        currency: order.currency,
        total: order.total,
      },
      data: {
        status: 'paid',
        paidAt: new Date(),
        mpPaymentId: approved.id,
        cancelledAt: null,
        cancelReason: null,
      },
    });
    if (updated.count === 0) return;

    await createStatusChangedEvent(tx, {
      tenantId: order.tenantId,
      orderId: order.id,
      status: 'paid',
    });
    transitioned = true;
  });

  if (!transitioned) {
    return 'unchanged';
  }

  if (wasExpiredCancellation) {
    await recordAudit({
      tenantId: order.tenantId,
      action: 'order.paid_after_expiry',
      entityType: 'order',
      entityId: order.id,
      metadata: {
        number: order.number,
        mpPaymentId: approved.id,
        total: money(order.total),
      },
    });
  } else {
    await recordAudit({
      tenantId: order.tenantId,
      action: 'order.paid',
      entityType: 'order',
      entityId: order.id,
      metadata: {
        number: order.number,
        mpPaymentId: approved.id,
        total: money(order.total),
      },
    });
  }

  await enqueueOrderNotification(order.id, 'paid');

  return 'paid';
}

/**
 * Vence pedidos `pending_payment` con `expiresAt` pasado: cancela y devuelve stock.
 * Idempotente. No avisa al comprador (nunca pagó).
 */
export async function expirePendingOrders(now: Date = new Date()): Promise<number> {
  const expired = await prisma.order.findMany({
    where: {
      status: 'pending_payment',
      expiresAt: { lt: now },
    },
    include: { items: { select: { variantId: true, quantity: true } } },
    take: 100,
  });

  let count = 0;
  for (const order of expired) {
    let cancelled = false;
    await prisma.$transaction(async (tx) => {
      const current = await tx.order.findUnique({ where: { id: order.id } });
      if (!current || current.status !== 'pending_payment') return;

      const updated = await tx.order.updateMany({
        where: { id: order.id, status: 'pending_payment' },
        data: {
          status: 'cancelled',
          cancelledAt: now,
          cancelReason: 'payment_expired',
          paymentUrl: null,
        },
      });
      if (updated.count === 0) return;
      await restoreStockForOrder(tx, order, 'cancellation');

      await createStatusChangedEvent(tx, {
        tenantId: order.tenantId,
        orderId: order.id,
        status: 'cancelled',
        message: 'payment_expired',
      });
      cancelled = true;
      count += 1;
    });

    if (cancelled) {
      await recordAudit({
        tenantId: order.tenantId,
        action: 'order.expired',
        entityType: 'order',
        entityId: order.id,
        metadata: { number: order.number },
      });
    }
  }
  return count;
}

/**
 * Ciclo periódico: sincroniza pagos pendientes recientes y vence los expirados.
 */
export async function processOrderPaymentsCycle(
  fetchImpl: FetchLike = defaultFetch,
): Promise<void> {
  const since = new Date(Date.now() - PENDING_SYNC_LOOKBACK_MS);
  const pending = await prisma.order.findMany({
    where: {
      status: 'pending_payment',
      createdAt: { gte: since },
    },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: PENDING_SYNC_BATCH,
  });

  for (const row of pending) {
    try {
      await syncOrderPayment(row.id, fetchImpl);
    } catch (error) {
      console.error(
        `processOrderPaymentsCycle: sync falló para ${row.id}`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  try {
    await expirePendingOrders();
  } catch (error) {
    console.error(
      'processOrderPaymentsCycle: vencimiento falló',
      error instanceof Error ? error.message : error,
    );
  }
}

type OrderWithItems = Prisma.OrderGetPayload<{
  include: { items: true };
}>;

const CANCELLABLE_STATUSES = new Set(['pending_payment', 'paid', 'preparing']);

/** Cancela un pedido del panel y devuelve stock. */
export async function cancelOrderInTransaction(
  tx: Prisma.TransactionClient,
  orderId: string,
  tenantId: string,
  reason: string | null,
  options: { actorUserId?: string | null } = {},
): Promise<
  | { ok: true; order: OrderWithItems; wasPaid: boolean; fromStatus: string }
  | { ok: false; error: 'not_found' | 'invalid_status' }
> {
  const order = await tx.order.findFirst({
    where: { id: orderId, tenantId },
    include: { items: true },
  });
  if (!order) return { ok: false, error: 'not_found' };
  if (!CANCELLABLE_STATUSES.has(order.status)) {
    return { ok: false, error: 'invalid_status' };
  }

  const fromStatus = order.status;
  const wasPaid = order.status === 'paid' || order.status === 'preparing' || Boolean(order.paidAt);
  // Guarda de estado: si otro proceso cambió el pedido, no tocar stock.
  const guarded = await tx.order.updateMany({
    where: { id: order.id, tenantId, status: order.status },
    data: {
      status: 'cancelled',
      cancelledAt: new Date(),
      cancelReason: reason?.trim() || 'cancelled_by_merchant',
      paymentUrl: null,
    },
  });
  if (guarded.count === 0) return { ok: false, error: 'invalid_status' };
  await restoreStockForOrder(tx, order, 'cancellation');
  const updated = await tx.order.findUniqueOrThrow({
    where: { id: order.id },
    include: { items: { orderBy: { id: 'asc' } } },
  });

  await createStatusChangedEvent(tx, {
    tenantId,
    orderId: order.id,
    status: 'cancelled',
    actorUserId: options.actorUserId,
    message: updated.cancelReason,
  });

  return { ok: true, order: updated, wasPaid, fromStatus };
}
