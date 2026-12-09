import type { Product } from '@prisma/client';
import { prisma } from '../db/prisma';
import {
  effectiveLimits,
  isBillableProduct,
  startOfMonthArgentina,
  type BillableProduct,
  type PlanLimits,
} from './plans';

export async function countAiConversationsThisMonth(tenantId: string, now = new Date()): Promise<number> {
  const monthStart = startOfMonthArgentina(now);
  const grouped = await prisma.message.groupBy({
    by: ['conversationId'],
    where: {
      tenantId,
      sender: 'bot',
      createdAt: { gte: monthStart },
    },
  });
  return grouped.length;
}

export async function conversationHadBotThisMonth(
  conversationId: string,
  tenantId: string,
  now = new Date(),
): Promise<boolean> {
  const monthStart = startOfMonthArgentina(now);
  const existing = await prisma.message.findFirst({
    where: {
      conversationId,
      tenantId,
      sender: 'bot',
      createdAt: { gte: monthStart },
    },
    select: { id: true },
  });
  return existing !== null;
}

export async function resolveProductLimits(
  tenantId: string,
  product: BillableProduct,
): Promise<{ limits: PlanLimits; plan: string | null; status: string | null; billingExempt: boolean }> {
  const row = await prisma.tenantProduct.findUnique({
    where: { tenantId_product: { tenantId, product } },
    select: { plan: true, status: true, billingExempt: true },
  });
  const subscription = await prisma.subscription.findUnique({
    where: { tenantId },
    select: { extraAgents: true, status: true, currentPeriodEnd: true },
  });
  // Las personas extra valen si están pagas: suscripción autorizada, o cancelada con un período
  // ya cobrado que sigue corriendo. Un checkout abierto y sin pagar no habilita nada.
  const paid =
    subscription?.status === 'authorized' ||
    (subscription?.status === 'cancelled' &&
      subscription.currentPeriodEnd !== null &&
      subscription.currentPeriodEnd > new Date());
  const extras = subscription && paid ? subscription.extraAgents : 0;
  return {
    limits: effectiveLimits(product, row?.plan ?? null, product === 'crm' ? extras : 0),
    plan: row?.plan ?? null,
    status: row?.status ?? null,
    billingExempt: row?.billingExempt ?? false,
  };
}

export async function agentLimitForTenant(tenantId: string): Promise<number> {
  const { limits } = await resolveProductLimits(tenantId, 'crm');
  return limits.agents ?? 0;
}

export async function aiConversationsLimitForTenant(tenantId: string): Promise<number> {
  const { limits } = await resolveProductLimits(tenantId, 'crm');
  return limits.aiConversations ?? 0;
}

export async function productsLimitForTenant(tenantId: string): Promise<number | null> {
  const row = await prisma.tenantProduct.findUnique({
    where: { tenantId_product: { tenantId, product: 'ecommerce' } },
    select: { plan: true, status: true },
  });
  if (!row) {
    return null;
  }
  const limits = effectiveLimits('ecommerce', row.plan);
  return limits.products === undefined ? null : limits.products;
}

export function productLabel(product: Product): string {
  if (product === 'crm') return 'Kora CRM';
  if (product === 'ecommerce') return 'Kora E-commerce';
  return 'Kora Tickets';
}

export function asBillable(product: Product): BillableProduct | null {
  return isBillableProduct(product) ? product : null;
}
