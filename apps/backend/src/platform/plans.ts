import type { Product } from '@prisma/client';

export const TRIAL_DAYS = 14;
export const GRACE_DAYS = 10;
export const COMBO_DISCOUNT_PERCENT = 15;
export const EXTRA_AGENT_PRICE = 19_000;
export const MAX_EXTRA_AGENTS = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

export type CrmPlanId = 'inicial' | 'crecimiento' | 'escala';
export type EcommercePlanId = 'basico' | 'pro';
export type BillableProduct = 'crm' | 'ecommerce';
export type PlanId = CrmPlanId | EcommercePlanId;

export interface PlanLimits {
  agents?: number;
  aiConversations?: number;
  /** `null` = ilimitado */
  products?: number | null;
}

export interface PlanDefinition {
  id: string;
  name: string;
  price: number;
  limits: PlanLimits;
}

export interface QuoteItemInput {
  product: BillableProduct;
  plan: string;
}

export interface QuoteLine {
  product: BillableProduct;
  plan: string;
  label: string;
  amount: number;
}

export interface QuoteResult {
  lines: QuoteLine[];
  subtotal: number;
  discount: number;
  total: number;
}

export const CRM_PLANS: Record<CrmPlanId, PlanDefinition> = {
  inicial: {
    id: 'inicial',
    name: 'Inicial',
    price: 55_000,
    limits: { agents: 2, aiConversations: 300 },
  },
  crecimiento: {
    id: 'crecimiento',
    name: 'Crecimiento',
    price: 155_000,
    limits: { agents: 5, aiConversations: 1_500 },
  },
  escala: {
    id: 'escala',
    name: 'Escala',
    price: 355_000,
    limits: { agents: 10, aiConversations: 5_000 },
  },
};

export const ECOMMERCE_PLANS: Record<EcommercePlanId, PlanDefinition> = {
  basico: {
    id: 'basico',
    name: 'Básico',
    price: 23_000,
    limits: { products: 100 },
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    price: 61_000,
    limits: { products: null },
  },
};

export function trialEndsAtFrom(now = Date.now()): Date {
  return new Date(now + TRIAL_DAYS * DAY_MS);
}

export function isCrmPlanId(value: string): value is CrmPlanId {
  return value in CRM_PLANS;
}

export function isEcommercePlanId(value: string): value is EcommercePlanId {
  return value in ECOMMERCE_PLANS;
}

export function isBillableProduct(value: string): value is BillableProduct {
  return value === 'crm' || value === 'ecommerce';
}

export function plansForProduct(product: BillableProduct): PlanDefinition[] {
  if (product === 'crm') {
    return Object.values(CRM_PLANS);
  }
  return Object.values(ECOMMERCE_PLANS);
}

export function planDefinition(product: BillableProduct, plan: string): PlanDefinition | null {
  if (product === 'crm' && isCrmPlanId(plan)) {
    return CRM_PLANS[plan];
  }
  if (product === 'ecommerce' && isEcommercePlanId(plan)) {
    return ECOMMERCE_PLANS[plan];
  }
  return null;
}

/** Plan más alto del producto: se usa en prueba (sin `plan` contratado). */
export function highestPlanId(product: BillableProduct): PlanId {
  return product === 'crm' ? 'escala' : 'pro';
}

/**
 * Límites efectivos de un producto. `plan` null → prueba → plan más alto.
 * `extraAgents` solo suma al cupo de agentes del CRM.
 */
export function effectiveLimits(
  product: BillableProduct,
  plan: string | null,
  extraAgents = 0,
): PlanLimits {
  const planId = plan && planDefinition(product, plan) ? plan : highestPlanId(product);
  const def = planDefinition(product, planId)!;
  const limits: PlanLimits = { ...def.limits };
  if (product === 'crm' && typeof limits.agents === 'number') {
    const extras = Math.max(0, Math.min(MAX_EXTRA_AGENTS, Math.floor(extraAgents)));
    limits.agents = limits.agents + extras;
  }
  return limits;
}

export function catalogForBilling(): {
  products: Array<{
    product: BillableProduct;
    name: string;
    plans: Array<{
      id: string;
      name: string;
      price: number;
      limits: PlanLimits;
    }>;
  }>;
  extraAgentPrice: number;
  comboDiscountPercent: number;
  trialDays: number;
  graceDays: number;
} {
  return {
    products: [
      {
        product: 'crm',
        name: 'Kora CRM',
        plans: Object.values(CRM_PLANS).map((p) => ({
          id: p.id,
          name: p.name,
          price: p.price,
          limits: p.limits,
        })),
      },
      {
        product: 'ecommerce',
        name: 'Kora E-commerce',
        plans: Object.values(ECOMMERCE_PLANS).map((p) => ({
          id: p.id,
          name: p.name,
          price: p.price,
          limits: p.limits,
        })),
      },
    ],
    extraAgentPrice: EXTRA_AGENT_PRICE,
    comboDiscountPercent: COMBO_DISCOUNT_PERCENT,
    trialDays: TRIAL_DAYS,
    graceDays: GRACE_DAYS,
  };
}

export function quote(input: {
  items: QuoteItemInput[];
  extraAgents?: number;
}): QuoteResult {
  const extraAgents = Math.max(0, Math.floor(input.extraAgents ?? 0));
  if (extraAgents > MAX_EXTRA_AGENTS) {
    throw new QuoteError(`Como máximo se pueden contratar ${MAX_EXTRA_AGENTS} agentes extra.`);
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new QuoteError('La cotización necesita al menos un producto.');
  }

  const seen = new Set<BillableProduct>();
  const lines: QuoteLine[] = [];

  for (const item of input.items) {
    if (!isBillableProduct(item.product)) {
      throw new QuoteError(`Producto no facturable: ${item.product}`);
    }
    if (seen.has(item.product)) {
      throw new QuoteError(`El producto ${item.product} está duplicado en la cotización.`);
    }
    seen.add(item.product);

    const def = planDefinition(item.product, item.plan);
    if (!def) {
      throw new QuoteError(`Plan inválido para ${item.product}: ${item.plan}`);
    }
    lines.push({
      product: item.product,
      plan: item.plan,
      label: `${item.product === 'crm' ? 'CRM' : 'E-commerce'} ${def.name}`,
      amount: def.price,
    });
  }

  if (extraAgents > 0) {
    if (!seen.has('crm')) {
      throw new QuoteError('Los agentes extra requieren el plan de CRM.');
    }
    lines.push({
      product: 'crm',
      plan: 'extra_agents',
      label: `${extraAgents} agente${extraAgents === 1 ? '' : 's'} extra`,
      amount: extraAgents * EXTRA_AGENT_PRICE,
    });
  }

  const subtotal = lines.reduce((sum, line) => sum + line.amount, 0);
  const hasCombo = seen.has('crm') && seen.has('ecommerce');
  const discount = hasCombo ? Math.round(subtotal * (COMBO_DISCOUNT_PERCENT / 100)) : 0;
  const total = subtotal - discount;

  return { lines, subtotal, discount, total };
}

export class QuoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuoteError';
  }
}

/** Inicio del mes calendario en hora argentina (America/Argentina/Buenos_Aires). */
export function startOfMonthArgentina(now = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const get = (type: string): number => {
    const part = parts.find((p) => p.type === type);
    return part ? Number(part.value) : NaN;
  };

  const year = get('year');
  const month = get('month');
  // Medianoche del día 1 en Argentina = UTC+3 en verano / UTC+3 fijo (sin DST desde 2009).
  // Argentina está en UTC-3 todo el año: medianoche AR = 03:00 UTC del mismo día civil.
  return new Date(Date.UTC(year, month - 1, 1, 3, 0, 0, 0));
}

export function isProductKey(value: string): value is Product {
  return value === 'crm' || value === 'ecommerce' || value === 'tickets';
}
