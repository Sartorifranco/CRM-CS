import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { channelRulesFor } from '../../ai/AIEngineService';
import { parseAuthorizationInput } from '../../routes/mercadolibre';
import { parseMlContact } from './MercadoLibreAdapter';
import { mlAuthorizationUrl, splitForLimit } from './ml-api';
import { itemLine } from './poll';

describe('Mercado Libre: piezas sin red', () => {
  it('parte los mensajes largos sin cortar palabras', () => {
    const text = 'Hola. '.repeat(100).trim();
    const parts = splitForLimit(text, 350);
    assert.ok(parts.length > 1);
    assert.ok(parts.every((part) => part.length <= 350));
    assert.equal(parts.join(' '), text);
    assert.deepEqual(splitForLimit('corto', 350), ['corto']);
  });

  it('lee el código suelto o la dirección entera de vuelta', () => {
    assert.deepEqual(parseAuthorizationInput('TG-abc-123'), { code: 'TG-abc-123', state: null });
    assert.deepEqual(parseAuthorizationInput('https://www.google.com/?code=TG-xyz&state=s1'), {
      code: 'TG-xyz',
      state: 's1',
    });
    assert.deepEqual(parseAuthorizationInput('google.com/?code=TG-q&state=s2'), { code: 'TG-q', state: 's2' });
  });

  it('arma la dirección de autorización con state', () => {
    const url = new URL(mlAuthorizationUrl('123', 'https://ejemplo.com/vuelta', 'abc'));
    assert.equal(url.searchParams.get('client_id'), '123');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://ejemplo.com/vuelta');
    assert.equal(url.searchParams.get('state'), 'abc');
    assert.equal(url.searchParams.get('response_type'), 'code');
  });

  it('distingue contacto de pregunta y de compra', () => {
    assert.deepEqual(parseMlContact('12345'), { kind: 'buyer', buyerId: '12345' });
    assert.deepEqual(parseMlContact('pack:2000001:777'), { kind: 'pack', packId: '2000001', buyerId: '777' });
    assert.throws(() => parseMlContact('pack:abc'));
  });

  it('describe la publicación con precio y stock', () => {
    const line = itemLine(
      { title: 'Taladro 13mm', price: 45000, currency: 'ARS', available: 3, permalink: null },
      'MLA1',
    );
    assert.equal(line, 'Pregunta en «Taladro 13mm» ($ 45.000 · 3 disponibles)');
    assert.match(itemLine(null, 'MLA9'), /MLA9/);
  });

  it('le da a la IA las reglas de Mercado Libre y a nadie más', () => {
    assert.match(channelRulesFor('mercadolibre') ?? '', /No pases teléfonos/);
    assert.equal(channelRulesFor('whatsapp'), null);
  });
});
