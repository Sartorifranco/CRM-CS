/**
 * Vida de los tokens de sesión (panel y Super Admin). Al vencer hay que volver a entrar.
 * Además de `exp`, el verificador exige `iat` y corta por `maxAge`, así que un token firmado
 * con un vencimiento más largo tampoco pasa de este plazo.
 */
export const SESSION_TOKEN_TTL = '12h';

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Los ids son columnas uuid: un valor con otro formato haría fallar la consulta con 500. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function isTokenVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}
