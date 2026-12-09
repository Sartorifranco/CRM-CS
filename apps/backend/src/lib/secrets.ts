import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Cifrado de credenciales guardadas (contraseñas de correo, tokens de Mercado Pago y Telegram,
 * headers de acciones). La clave vive en SECRETS_KEY, fuera de la base: una copia de la base sola
 * no alcanza para usarlas.
 *
 * Sin SECRETS_KEY todo sigue funcionando en texto plano (desarrollo y tests). Los valores viejos
 * sin prefijo se leen tal cual, así se puede activar en un servidor que ya tiene datos.
 */
const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

let warned = false;

function secretsKey(): Buffer | null {
  const raw = process.env.SECRETS_KEY?.trim();
  if (!raw) {
    if (process.env.NODE_ENV === 'production' && !warned) {
      warned = true;
      console.warn('SECRETS_KEY no está definida: las credenciales de los clientes se guardan sin cifrar.');
    }
    return null;
  }
  if (raw.length < 32) {
    throw new Error('SECRETS_KEY tiene que tener al menos 32 caracteres');
  }
  return createHash('sha256').update(raw).digest();
}

export function isEncrypted(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function encryptSecret(value: string): string {
  const key = secretsKey();
  if (!key || isEncrypted(value)) {
    return value;
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function decryptSecret(value: string): string {
  if (!isEncrypted(value)) {
    return value;
  }
  const key = secretsKey();
  if (!key) {
    throw new Error('Hay credenciales cifradas pero falta SECRETS_KEY');
  }
  const data = Buffer.from(value.slice(PREFIX.length), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, IV_BYTES));
  decipher.setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([
    decipher.update(data.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]).toString('utf8');
}

/** Cifra los valores y deja los nombres a la vista (la pantalla solo muestra los nombres). */
export function encryptHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, encryptSecret(value)]),
  );
}
