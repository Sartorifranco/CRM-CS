import type { MessageContentType } from '../types';

/** Lo que se usa de un `Message` de whatsapp-web.js. Separado para poder probarlo sin Chromium. */
export interface WhatsAppMessageLike {
  from: string;
  to?: string;
  body?: string;
  type?: string;
  isStatus?: boolean;
}

const CONTENT_TYPES: Record<string, MessageContentType> = {
  chat: 'text',
  list_response: 'text',
  buttons_response: 'text',
  ptt: 'audio',
  audio: 'audio',
  image: 'image',
  album: 'image',
  video: 'video',
  ptv: 'video',
  document: 'document',
  sticker: 'sticker',
  location: 'location',
  vcard: 'contact',
  multi_vcard: 'contact',
};

/** Solo chats con una persona: ni grupos, ni difusiones, ni canales, ni estados. */
export function isPersonChat(chatId: string | undefined): chatId is string {
  return typeof chatId === 'string' && (chatId.endsWith('@c.us') || chatId.endsWith('@lid'));
}

/**
 * Tipo de contenido, o `null` si es un aviso del sistema (cambio de clave, llamada perdida,
 * mensaje borrado) que no hay que guardar ni contestar.
 */
export function contentTypeOf(message: WhatsAppMessageLike): MessageContentType | null {
  const mapped = CONTENT_TYPES[message.type ?? 'chat'];
  if (mapped) {
    return mapped === 'text' && !message.body?.trim() ? null : mapped;
  }
  return message.body?.trim() ? 'text' : null;
}

/** En ubicaciones y tarjetas `body` trae una miniatura o datos crudos, no algo para leer. */
export function readableBody(message: WhatsAppMessageLike, contentType: MessageContentType): string {
  if (contentType === 'location' || contentType === 'contact' || contentType === 'sticker') {
    return '';
  }
  return message.body ?? '';
}

/**
 * Identificador que se guarda en el contacto: los dígitos si se conoce el teléfono. WhatsApp a
 * veces informa un id privado (`@lid`) que no es un teléfono: se guarda entero para poder contestar.
 */
export function contactIdFromChat(chatId: string, phoneChatId?: string | null): string {
  const known = phoneChatId?.endsWith('@c.us') ? phoneChatId : chatId;
  return known.endsWith('@c.us') ? known.slice(0, -'@c.us'.length) : known;
}
