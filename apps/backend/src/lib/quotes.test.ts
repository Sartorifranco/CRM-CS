import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { displayStatus, followUpDate, quoteTotal, readQuoteItems, validUntilFrom } from './quotes';

describe('presupuestos: cálculos', () => {
  it('suma ítems con decimales y aplica el descuento', () => {
    const items = [
      { description: 'Cable 2,5 mm', quantity: 12.5, unitPrice: 85_000 },
      { description: 'Mano de obra', quantity: 1, unitPrice: 4_000_000 },
    ];
    assert.equal(quoteTotal(items, 0), 1_062_500 + 4_000_000);
    assert.equal(quoteTotal(items, 10), 5_062_500 - 506_250);
  });

  it('descarta ítems rotos', () => {
    const items = readQuoteItems([
      { description: '  Tornillos ', quantity: 3, unitPrice: 150 },
      { description: '', quantity: 1, unitPrice: 1 },
      { description: 'Negativo', quantity: -1, unitPrice: 1 },
      { description: 'Precio con coma', quantity: 1, unitPrice: 10.5 },
      'basura',
    ]);
    assert.deepEqual(items, [{ description: 'Tornillos', quantity: 3, unitPrice: 150 }]);
  });

  it('un enviado con la validez vencida se muestra vencido', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    assert.equal(displayStatus('sent', new Date('2026-12-09T12:00:00Z'), now), 'expired');
    assert.equal(displayStatus('sent', new Date('2026-12-11T12:00:00Z'), now), 'sent');
    assert.equal(displayStatus('accepted', new Date('2026-12-01T12:00:00Z'), now), 'accepted');
  });

  it('la validez termina a la medianoche argentina', () => {
    const until = validUntilFrom(15, new Date('2026-12-09T23:30:00Z')); // 20:30 en Córdoba
    assert.equal(until.toISOString(), '2026-12-25T02:59:59.000Z');
  });

  it('el seguimiento cae en día hábil a las 10', () => {
    // Jueves 10/12 + 2 días = sábado → lunes 14 a las 10 (13:00 UTC).
    assert.equal(followUpDate(2, new Date('2026-12-10T15:00:00Z')).toISOString(), '2026-12-14T13:00:00.000Z');
  });
});
