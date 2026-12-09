import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAutomatedEmail } from './automated';

function check(from: string, headers: Record<string, unknown> = {}): boolean {
  return isAutomatedEmail(from, (name) => headers[name]);
}

describe('correos automáticos', () => {
  it('reconoce remitentes que no leen respuestas', () => {
    for (const from of ['noreply@ml.com', 'no-reply@x.com', 'no_responder@banco.com.ar', 'mailer-daemon@gmail.com', 'bounces+12@x.com']) {
      assert.equal(check(from), true, from);
    }
  });

  it('reconoce boletines y contestadores por sus encabezados', () => {
    assert.equal(check('ana@x.com', { 'auto-submitted': 'auto-replied' }), true);
    assert.equal(check('ana@x.com', { precedence: 'bulk' }), true);
    assert.equal(check('ofertas@x.com', { list: { unsubscribe: { url: 'https://x.com/baja' } } }), true);
  });

  it('deja pasar a una persona', () => {
    assert.equal(check('laura@ferreteria.com.ar'), false);
    assert.equal(check('noelia@x.com', { 'auto-submitted': 'no' }), false);
    assert.equal(check('ventas@proveedor.com', { precedence: 'normal' }), false);
  });
});
