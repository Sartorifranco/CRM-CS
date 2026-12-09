import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COMBO_DISCOUNT_PERCENT,
  EXTRA_AGENT_PRICE,
  QuoteError,
  effectiveLimits,
  quote,
  startOfMonthArgentina,
} from './plans';

describe('quote', () => {
  it('cotiza CRM + e-commerce con 15 % de combo y agentes extra', () => {
    const result = quote({
      items: [
        { product: 'crm', plan: 'inicial' },
        { product: 'ecommerce', plan: 'basico' },
      ],
      extraAgents: 2,
    });

    assert.equal(result.lines.length, 3);
    assert.equal(result.subtotal, 55_000 + 23_000 + 2 * EXTRA_AGENT_PRICE); // 116_000
    assert.equal(result.discount, Math.round(result.subtotal * (COMBO_DISCOUNT_PERCENT / 100)));
    assert.equal(result.discount, 17_400);
    assert.equal(result.total, 98_600);
  });

  it('sin combo no aplica descuento', () => {
    const result = quote({
      items: [{ product: 'crm', plan: 'crecimiento' }],
      extraAgents: 0,
    });
    assert.equal(result.subtotal, 155_000);
    assert.equal(result.discount, 0);
    assert.equal(result.total, 155_000);
  });

  it('rechaza plan inválido o agentes extra sin CRM', () => {
    assert.throws(
      () => quote({ items: [{ product: 'crm', plan: 'pro' }] }),
      (error: unknown) => error instanceof QuoteError,
    );
    assert.throws(
      () =>
        quote({
          items: [{ product: 'ecommerce', plan: 'pro' }],
          extraAgents: 1,
        }),
      (error: unknown) => error instanceof QuoteError,
    );
  });
});

describe('effectiveLimits', () => {
  it('en prueba usa el plan más alto; agentes extra suman al cupo', () => {
    const trial = effectiveLimits('crm', null);
    assert.equal(trial.agents, 10);
    assert.equal(trial.aiConversations, 5_000);

    const paid = effectiveLimits('crm', 'inicial', 3);
    assert.equal(paid.agents, 5);
    assert.equal(paid.aiConversations, 300);

    const ecom = effectiveLimits('ecommerce', 'basico');
    assert.equal(ecom.products, 100);
    assert.equal(effectiveLimits('ecommerce', null).products, null);
  });
});

describe('startOfMonthArgentina', () => {
  it('devuelve el 1° del mes civil argentino en UTC', () => {
    // 15 nov 2026 02:00 UTC = 14 nov 23:00 AR → mes noviembre
    const mid = startOfMonthArgentina(new Date('2026-11-15T02:00:00.000Z'));
    assert.equal(mid.toISOString(), '2026-11-01T03:00:00.000Z');

    // 1 nov 2026 02:00 UTC = 31 oct 23:00 AR → mes octubre
    const edge = startOfMonthArgentina(new Date('2026-11-01T02:00:00.000Z'));
    assert.equal(edge.toISOString(), '2026-10-01T03:00:00.000Z');
  });
});
