import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { decryptSecret, encryptHeaders, encryptSecret, isEncrypted } from './secrets';

const KEY = 'clave-de-prueba-con-mas-de-32-caracteres';

describe('cifrado de credenciales', () => {
  const previous = process.env.SECRETS_KEY;
  afterEach(() => {
    if (previous === undefined) delete process.env.SECRETS_KEY;
    else process.env.SECRETS_KEY = previous;
  });

  it('cifra, descifra y no repite el resultado', () => {
    process.env.SECRETS_KEY = KEY;
    const one = encryptSecret('contraseña ñandú');
    assert.ok(isEncrypted(one) && !one.includes('contraseña'));
    assert.notEqual(one, encryptSecret('contraseña ñandú'));
    assert.equal(decryptSecret(one), 'contraseña ñandú');
    assert.equal(encryptSecret(one), one, 'cifrar dos veces no cambia nada');
    assert.deepEqual(Object.keys(encryptHeaders({ 'X-Api-Key': 'abc' })), ['X-Api-Key']);
  });

  it('lee lo guardado antes de activar el cifrado', () => {
    process.env.SECRETS_KEY = KEY;
    assert.equal(decryptSecret('APP_USR-viejo'), 'APP_USR-viejo');
  });

  it('sin clave guarda tal cual; con otra clave o una clave corta, falla', () => {
    process.env.SECRETS_KEY = KEY;
    const value = encryptSecret('token');
    process.env.SECRETS_KEY = `${KEY}-otra`;
    assert.throws(() => decryptSecret(value));
    process.env.SECRETS_KEY = 'corta';
    assert.throws(() => encryptSecret('token'), /32 caracteres/);
    delete process.env.SECRETS_KEY;
    assert.equal(encryptSecret('token'), 'token');
    assert.throws(() => decryptSecret(value), /SECRETS_KEY/);
  });
});
