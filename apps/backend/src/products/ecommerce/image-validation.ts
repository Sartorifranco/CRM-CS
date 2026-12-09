const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export type AllowedImageType = 'image/jpeg' | 'image/png' | 'image/webp';

export class ImageValidationError extends Error {
  constructor(
    readonly code: 'invalid_image' | 'image_too_large',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'ImageValidationError';
  }
}

function detectImageType(data: Buffer): AllowedImageType | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png';
  }
  // RIFF....WEBP
  if (
    data.length >= 12 &&
    data.toString('ascii', 0, 4) === 'RIFF' &&
    data.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function extensionForContentType(contentType: AllowedImageType): string {
  if (contentType === 'image/jpeg') return 'jpg';
  if (contentType === 'image/png') return 'png';
  return 'webp';
}

/**
 * Decodifica base64, verifica tamaño y bytes mágicos.
 * No confía en el contentType declarado: usa el detectado.
 */
export function decodeAndValidateImage(
  dataBase64: string,
  declaredContentType: string,
): { data: Buffer; contentType: AllowedImageType } {
  if (!ALLOWED_TYPES.has(declaredContentType)) {
    throw new ImageValidationError('invalid_image', 'Tipo de imagen no permitido.');
  }

  let data: Buffer;
  try {
    data = Buffer.from(dataBase64, 'base64');
  } catch {
    throw new ImageValidationError('invalid_image', 'No se pudo decodificar la imagen.');
  }

  // Buffer.from con base64 inválido no tira; un string basura puede dar buffer vacío o corto.
  if (data.length === 0) {
    throw new ImageValidationError('invalid_image', 'Imagen vacía.');
  }
  if (data.length > MAX_IMAGE_BYTES) {
    throw new ImageValidationError('image_too_large', 'La imagen supera los 3 MB.');
  }

  const detected = detectImageType(data);
  if (!detected) {
    throw new ImageValidationError('invalid_image', 'El archivo no es una imagen válida.');
  }
  // El declarado tiene que coincidir con lo detectado (evita etiquetar un PNG como JPEG).
  if (detected !== declaredContentType) {
    throw new ImageValidationError('invalid_image', 'El tipo declarado no coincide con el archivo.');
  }

  return { data, contentType: detected };
}
