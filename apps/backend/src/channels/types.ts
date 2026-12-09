export const MESSAGE_CONTENT_TYPES = [
  'text',
  'audio',
  'image',
  'video',
  'document',
  'sticker',
  'location',
  'contact',
] as const;

export type MessageContentType = (typeof MESSAGE_CONTENT_TYPES)[number];

export interface IncomingMessage {
  tenantId: string;
  channelId: string;
  externalContactId: string; // número de WhatsApp, dirección de email, etc.
  /** Nombre que informa el canal (perfil de WhatsApp, remitente del email). */
  contactName?: string;
  content: string;
  /** Sin valor: texto. Un archivo puede traer además un epígrafe en `content`. */
  contentType?: MessageContentType;
  externalMessageId: string;
  receivedAt: Date;
}

/** Mensaje que el negocio mandó desde su propio teléfono, por fuera de Kora. */
export type OwnMessage = IncomingMessage;

export interface ChannelAdapter {
  type: 'whatsapp' | 'email' | 'webchat' | 'telegram' | 'mercadolibre';
  connect(tenantId: string, config: unknown): Promise<void>;
  disconnect(tenantId: string): Promise<void>;
  sendMessage(tenantId: string, externalContactId: string, content: string): Promise<void>;
  getStatus(tenantId: string): Promise<'disconnected' | 'pending_qr' | 'connected' | 'error'>;
  onMessageReceived(handler: (msg: IncomingMessage) => Promise<void>): void;
}
