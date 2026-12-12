import { Prisma, type Product, type SubscriptionStatus } from '@prisma/client';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import {
  getPreapproval,
  platformMpAccessToken,
  searchAuthorizedPayments,
  type AuthorizedPaymentInfo,
  type FetchLike,
} from '../lib/mercadopago';
import {
  GRACE_DAYS,
  isBillableProduct,
  type QuoteItemInput,
} from './plans';

const DAY_MS = 24 * 60 * 60 * 1000;
const FAILED_PAYMENT_STATUSES = new Set([
  'rejected',
  'cancelled',
  'canceled',
  'refunded',
  'charged_back',
]);
const SUCCESSFUL_PAYMENT_STATUSES = new Set(['approved']);

export type MercadoPagoFetch = FetchLike;

let mpFetchOverride: MercadoPagoFetch | null = null;

/** Inyecta fetch de MP en tests. `null` vuelve al fetch global. */
export function setBillingMpFetch(fetchImpl: MercadoPagoFetch | null): void {
  mpFetchOverride = fetchImpl;
}

function mpFetch(): MercadoPagoFetch {
  return mpFetchOverride ?? fetch;
}

export function parseSubscriptionItems(value: unknown): QuoteItemInput[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: QuoteItemInput[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue;
    const record = raw as Record<string, unknown>;
    const product = record.product;
    const plan = record.plan;
    if (typeof product !== 'string' || typeof plan !== 'string') continue;
    if (!isBillableProduct(product)) continue;
    if (plan === 'extra_agents') continue;
    items.push({ product, plan });
  }
  return items;
}

function mapMpStatus(mpStatus: string): SubscriptionStatus {
  switch (mpStatus) {
    case 'authorized':
      return 'authorized';
    case 'paused':
      return 'paused';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    case 'pending':
    default:
      return 'pending';
  }
}

async function auditProductChange(
  tenantId: string,
  product: Product,
  from: string,
  to: string,
  reason: string,
): Promise<void> {
  if (from === to) return;
  await recordAudit({
    tenantId,
    actorUserId: null,
    action: 'billing.product_status_changed',
    entityType: 'tenant_product',
    entityId: product,
    metadata: { product, from, to, reason },
  });
}

interface PendingCheckout {
  amount: number;
  extraAgents: number;
  items: QuoteItemInput[];
  payerEmail: string;
  initPoint: string | null;
}

function parsePendingCheckout(value: unknown): PendingCheckout | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.amount !== 'number' || typeof raw.payerEmail !== 'string') {
    return null;
  }
  return {
    amount: raw.amount,
    extraAgents: typeof raw.extraAgents === 'number' ? raw.extraAgents : 0,
    items: parseSubscriptionItems(raw.items),
    payerEmail: raw.payerEmail,
    initPoint: typeof raw.initPoint === 'string' ? raw.initPoint : null,
  };
}

export interface PendingChange {
  id: string;
  amount: number;
  extraAgents: number;
  items: QuoteItemInput[];
  /** Pagos que Mercado Pago ya informaba al pedir el cambio: ninguno de ellos lo paga. */
  knownPaymentIds: string[];
}

export function parsePendingChange(value: unknown): PendingChange | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || typeof raw.amount !== 'number') {
    return null;
  }
  const items = parseSubscriptionItems(raw.items);
  if (items.length === 0) {
    return null;
  }
  return {
    id: raw.id,
    amount: raw.amount,
    extraAgents: typeof raw.extraAgents === 'number' ? raw.extraAgents : 0,
    items,
    knownPaymentIds: Array.isArray(raw.knownPaymentIds)
      ? raw.knownPaymentIds.filter((id): id is string => typeof id === 'string')
      : [],
  };
}

/**
 * Aplica el cambio de plan en espera solo si Mercado Pago informa un pago aprobado posterior al
 * pedido que cubre el total cotizado.
 */
async function applyPaidPendingChange(
  tenantId: string,
  pendingChangeValue: unknown,
  payments: AuthorizedPaymentInfo[],
): Promise<boolean> {
  const pending = parsePendingChange(pendingChangeValue);
  if (!pending) {
    return false;
  }
  const known = new Set(pending.knownPaymentIds);
  const paid = payments.some(
    (payment) =>
      !known.has(payment.id) &&
      SUCCESSFUL_PAYMENT_STATUSES.has(payment.status) &&
      payment.amount >= pending.amount,
  );
  if (!paid) {
    return false;
  }
  // Condicionado al id: si llega otro cambio entre medio, este no pisa al nuevo.
  const applied = await prisma.subscription.updateMany({
    where: { tenantId, pendingChange: { path: ['id'], equals: pending.id } },
    data: {
      amount: pending.amount,
      extraAgents: pending.extraAgents,
      items: pending.items as unknown as Prisma.InputJsonValue,
      pendingChange: Prisma.DbNull,
    },
  });
  return applied.count > 0;
}

/**
 * Pasa el checkout en espera a suscripción vigente cuando Mercado Pago lo autoriza, o lo descarta
 * si se canceló. Mientras siga pendiente no toca nada: el acceso depende del período ya pago.
 */
async function promotePendingCheckout(tenantId: string): Promise<void> {
  const subscription = await prisma.subscription.findUnique({ where: { tenantId } });
  const pendingId = subscription?.pendingPreapprovalId;
  const token = platformMpAccessToken();
  if (!subscription || !pendingId || !token) {
    return;
  }
  const preapproval = await getPreapproval(token, pendingId, mpFetch());
  const status = mapMpStatus(preapproval.status);
  const checkout = parsePendingCheckout(subscription.pendingCheckout);

  if (status === 'cancelled' || !checkout) {
    await prisma.subscription.updateMany({
      where: { tenantId, pendingPreapprovalId: pendingId },
      data: { pendingPreapprovalId: null, pendingCheckout: Prisma.DbNull },
    });
    return;
  }
  if (status !== 'authorized') {
    return;
  }

  // Condicionado al id: si el webhook y el ciclo llegan juntos, uno solo lo promueve.
  const promoted = await prisma.subscription.updateMany({
    where: { tenantId, pendingPreapprovalId: pendingId },
    data: {
      mpPreapprovalId: pendingId,
      mpStatus: preapproval.status,
      status,
      amount: checkout.amount,
      extraAgents: checkout.extraAgents,
      items: checkout.items as unknown as Prisma.InputJsonValue,
      payerEmail: checkout.payerEmail,
      initPoint: checkout.initPoint,
      cancelAtPeriodEnd: false,
      pendingPreapprovalId: null,
      pendingCheckout: Prisma.DbNull,
      pendingChange: Prisma.DbNull,
    },
  });
  if (promoted.count === 0) {
    return;
  }

  // Lo que estaba pago y no está en el plan nuevo sigue hasta el fin de su período y después corta.
  const kept = new Set(checkout.items.map((item) => item.product));
  for (const item of parseSubscriptionItems(subscription.items)) {
    if (kept.has(item.product)) continue;
    await prisma.tenantProduct.updateMany({
      where: { tenantId, product: item.product, status: 'active', billingExempt: false },
      data: { status: 'past_due', graceEndsAt: subscription.currentPeriodEnd ?? new Date() },
    });
  }
}

/**
 * Única fuente de verdad de la suscripción MP de un tenant.
 * Idempotente: consultar MP y alinear productos + fila Subscription.
 */
export async function syncSubscription(tenantId: string): Promise<void> {
  await promotePendingCheckout(tenantId);
  const subscription = await prisma.subscription.findUnique({ where: { tenantId } });
  if (!subscription?.mpPreapprovalId) {
    await prisma.subscription.updateMany({
      where: { tenantId },
      data: { lastSyncAt: new Date() },
    });
    return;
  }

  const token = platformMpAccessToken();
  if (!token) {
    console.warn('MP_PLATFORM_ACCESS_TOKEN vacío: no se puede sincronizar la suscripción.');
    return;
  }

  const fetchImpl = mpFetch();
  const preapproval = await getPreapproval(token, subscription.mpPreapprovalId, fetchImpl);
  const payments = await searchAuthorizedPayments(token, subscription.mpPreapprovalId, fetchImpl);

  const mpStatus = preapproval.status || subscription.mpStatus || 'pending';
  const status = mapMpStatus(mpStatus);
  let items = parseSubscriptionItems(subscription.items);
  if (status === 'authorized' && (await applyPaidPendingChange(tenantId, subscription.pendingChange, payments))) {
    const applied = await prisma.subscription.findUniqueOrThrow({
      where: { tenantId },
      select: { items: true },
    });
    items = parseSubscriptionItems(applied.items);
  }
  const now = new Date();

  const latestPayment = payments
    .slice()
    .sort((a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0))[0];
  const lastPaymentFailed =
    latestPayment !== undefined && FAILED_PAYMENT_STATUSES.has(latestPayment.status);

  await prisma.subscription.update({
    where: { tenantId },
    data: {
      mpStatus,
      status,
      // Cancelado en MP (también desde la app de MP, no solo con /billing/cancel): el acceso
      // sigue hasta el fin del período y después expira (runBillingCycle).
      ...(status === 'cancelled' ? { cancelAtPeriodEnd: true, pendingChange: Prisma.DbNull } : {}),
      // En un checkout que nunca se pagó, Mercado Pago también informa una próxima fecha, pero ahí
      // no hay ningún período cobrado: solo se guarda si la suscripción está o estuvo paga.
      ...(preapproval.nextPaymentDate &&
      (status === 'authorized' ||
        subscription.status === 'authorized' ||
        subscription.currentPeriodEnd !== null)
        ? { currentPeriodEnd: preapproval.nextPaymentDate }
        : {}),
      lastSyncAt: now,
      ...(preapproval.initPoint ? { initPoint: preapproval.initPoint } : {}),
    },
  });

  if (status === 'authorized' && !lastPaymentFailed) {
    for (const item of items) {
      const existing = await prisma.tenantProduct.findUnique({
        where: { tenantId_product: { tenantId, product: item.product } },
        select: { status: true, billingExempt: true },
      });
      if (existing?.billingExempt) continue;

      const previous = existing?.status ?? 'missing';
      await prisma.tenantProduct.upsert({
        where: { tenantId_product: { tenantId, product: item.product } },
        create: {
          tenantId,
          product: item.product,
          status: 'active',
          plan: item.plan,
          graceEndsAt: null,
        },
        update: {
          status: 'active',
          plan: item.plan,
          graceEndsAt: null,
        },
      });
      await auditProductChange(tenantId, item.product, previous, 'active', 'preapproval_authorized');
    }
    return;
  }

  if (status === 'authorized' && lastPaymentFailed) {
    for (const item of items) {
      const existing = await prisma.tenantProduct.findUnique({
        where: { tenantId_product: { tenantId, product: item.product } },
        select: { status: true, graceEndsAt: true, billingExempt: true },
      });
      if (!existing || existing.billingExempt) continue;

      const graceEndsAt = existing.graceEndsAt ?? new Date(now.getTime() + GRACE_DAYS * DAY_MS);
      const previous = existing.status;
      await prisma.tenantProduct.update({
        where: { tenantId_product: { tenantId, product: item.product } },
        data: {
          status: 'past_due',
          graceEndsAt,
        },
      });
      await auditProductChange(
        tenantId,
        item.product,
        previous,
        'past_due',
        'authorized_payment_failed',
      );
    }
  }
}

/**
 * Ciclo de vencimientos: prueba, gracia y cancelación al final del período.
 * No aplica a `billingExempt`. Los datos nunca se borran.
 */
export async function runBillingCycle(now = new Date()): Promise<void> {
  const trialingExpired = await prisma.tenantProduct.findMany({
    where: {
      status: 'trialing',
      billingExempt: false,
      trialEndsAt: { lt: now },
    },
    select: { id: true, tenantId: true, product: true, status: true },
  });

  for (const row of trialingExpired) {
    const sub = await prisma.subscription.findUnique({
      where: { tenantId: row.tenantId },
      select: { status: true, items: true },
    });
    // Solo se salva si la suscripción autorizada INCLUYE este producto: si el tenant pagó
    // solo CRM, la prueba de e-commerce igual tiene que vencer.
    if (
      sub?.status === 'authorized' &&
      parseSubscriptionItems(sub.items).some((item) => item.product === row.product)
    ) {
      continue;
    }
    await prisma.tenantProduct.update({
      where: { id: row.id },
      data: { status: 'expired' },
    });
    await auditProductChange(row.tenantId, row.product, row.status, 'expired', 'trial_ended');
  }

  const graceExpired = await prisma.tenantProduct.findMany({
    where: {
      status: 'past_due',
      billingExempt: false,
      graceEndsAt: { lt: now },
    },
    select: { id: true, tenantId: true, product: true, status: true },
  });

  for (const row of graceExpired) {
    await prisma.tenantProduct.update({
      where: { id: row.id },
      data: { status: 'suspended' },
    });
    await auditProductChange(row.tenantId, row.product, row.status, 'suspended', 'grace_ended');
  }

  // No se filtra por `status`: el sync pasa la suscripción a 'cancelled' apenas MP cancela el
  // preapproval, y aun así sus productos tienen que expirar al terminar el período pago.
  // Idempotente: solo toca (y audita) lo que todavía no está expirado.
  const cancelling = await prisma.subscription.findMany({
    where: {
      cancelAtPeriodEnd: true,
      currentPeriodEnd: { lt: now },
    },
    select: { tenantId: true, items: true, status: true, mpStatus: true },
  });

  for (const sub of cancelling) {
    const items = parseSubscriptionItems(sub.items);
    let changed = false;
    for (const item of items) {
      const existing = await prisma.tenantProduct.findUnique({
        where: { tenantId_product: { tenantId: sub.tenantId, product: item.product } },
        select: { status: true, billingExempt: true },
      });
      if (!existing || existing.billingExempt || existing.status === 'expired') continue;
      await prisma.tenantProduct.update({
        where: { tenantId_product: { tenantId: sub.tenantId, product: item.product } },
        data: { status: 'expired' },
      });
      await auditProductChange(
        sub.tenantId,
        item.product,
        existing.status,
        'expired',
        'cancel_period_ended',
      );
      changed = true;
    }
    if (sub.status !== 'cancelled' || sub.mpStatus !== 'cancelled') {
      await prisma.subscription.update({
        where: { tenantId: sub.tenantId },
        data: { status: 'cancelled', mpStatus: 'cancelled' },
      });
      changed = true;
    }
    if (changed) {
      await recordAudit({
        tenantId: sub.tenantId,
        actorUserId: null,
        action: 'billing.subscription_cancelled_period_end',
        entityType: 'subscription',
        entityId: sub.tenantId,
        metadata: {},
      });
    }
  }
}

/** Sincroniza suscripciones con preapproval y corre el ciclo de vencimientos. */
export async function processBillingCycle(): Promise<void> {
  const subscriptions = await prisma.subscription.findMany({
    where: { mpPreapprovalId: { not: null } },
    select: { tenantId: true },
  });
  for (const sub of subscriptions) {
    try {
      await syncSubscription(sub.tenantId);
    } catch (error) {
      console.error(
        `syncSubscription ${sub.tenantId} falló`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  await runBillingCycle();
}

export type SubscriptionItemsJson = Prisma.InputJsonValue;
