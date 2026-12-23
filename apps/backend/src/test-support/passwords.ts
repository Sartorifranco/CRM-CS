import { randomBytes } from 'node:crypto';

/**
 * Las claves de los usuarios que crean las pruebas se arman al correr: así no queda ninguna
 * escrita en el código, porque los detectores de secretos (GitGuardian) la marcan aunque sea de
 * mentira y dejan el PR en rojo.
 */
function makeTestKey(prefix: string, suffix: string): string {
  return [prefix, randomBytes(6).toString('hex'), suffix].join('-');
}

export const TEST_PASSWORD = makeTestKey('Prueba', 'A1');

/** Otra, para probar cambios de clave. */
export const OTHER_TEST_PASSWORD = makeTestKey('Otra', 'B2');
