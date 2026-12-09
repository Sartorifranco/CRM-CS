import { mkdir, readdir, rm } from 'fs/promises';
import path from 'path';
import { toDataURL } from 'qrcode';
import WhatsApp from 'whatsapp-web.js';
import type { ChannelAdapter, IncomingMessage, OwnMessage } from '../types';
import { prisma } from '../../db/prisma';
import { notifyChannelDown } from '../../lib/channel-alert';
import { contactIdFromChat, contentTypeOf, isPersonChat, readableBody } from './incoming';
import { clearQr, readQr, saveQr } from './qrStore';

type RuntimeStatus = 'disconnected' | 'pending_qr' | 'connected' | 'error';

/** Esperas entre intentos de reconexión; después del último se sigue con el mismo valor. */
const RECONNECT_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000];
/** Intentos fallidos antes de avisar por mail (unos 2 minutos caído). */
const ALERT_AFTER_ATTEMPTS = 3;
/** Margen para saber si un mensaje propio salió de Kora: el evento puede llegar antes que el id. */
const OWN_MESSAGE_GRACE_MS = 3_000;
const MAX_REMEMBERED_SENT_IDS = 500;

const SESSIONS_ROOT = path.resolve(__dirname, '../../../whatsapp-sessions');

function sessionDataPath(tenantId: string): string {
  if (!/^[-_\w]+$/.test(tenantId)) {
    throw new Error('tenantId inválido para la sesión de WhatsApp');
  }
  const dataPath = path.resolve(SESSIONS_ROOT, tenantId);
  const relative = path.relative(SESSIONS_ROOT, dataPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('tenantId inválido para la sesión de WhatsApp');
  }
  return dataPath;
}

const CHROMIUM_LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];

/**
 * Chromium deja estos candados en el perfil y no los borra si el proceso muere sin cerrar bien.
 * Las sesiones viven en un volumen que sobrevive a cada deploy, pero el contenedor (y su hostname)
 * cambia: el Chromium nuevo ve el candado de "otra computadora" y se niega a arrancar. Solo es
 * seguro borrarlos porque un único worker maneja las sesiones y ya cerró el cliente anterior.
 */
export async function clearChromiumLocks(dataPath: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dataPath);
  } catch {
    return;
  }
  const profileDirs = [dataPath, ...entries.filter((name) => name.startsWith('session')).map((name) => path.join(dataPath, name))];
  await Promise.all(
    profileDirs.flatMap((dir) =>
      CHROMIUM_LOCK_FILES.map((file) => rm(path.join(dir, file), { force: true }).catch(() => undefined)),
    ),
  );
}

function readChannelId(config: unknown): string {
  if (typeof config !== 'object' || config === null) {
    throw new Error('La config de WhatsApp tiene que incluir channelId');
  }
  const channelId = (config as { channelId?: unknown }).channelId;
  if (typeof channelId !== 'string' || channelId.length === 0) {
    throw new Error('La config de WhatsApp tiene que incluir channelId');
  }
  return channelId;
}

function chatIdFor(externalContactId: string): string {
  if (externalContactId.includes('@')) {
    return externalContactId;
  }
  const digits = externalContactId.replace(/\D/g, '');
  if (!digits) {
    throw new Error('Número de WhatsApp inválido');
  }
  return `${digits}@c.us`;
}

function statusForDisconnect(reason: string): RuntimeStatus {
  if (reason === 'LOGOUT' || reason === 'UNPAIRED' || reason === 'UNPAIRED_IDLE') {
    return 'disconnected';
  }
  return 'error';
}

export class WhatsAppAdapter implements ChannelAdapter {
  readonly type = 'whatsapp' as const;

  private readonly clients = new Map<string, WhatsApp.Client>();
  private readonly channelIds = new Map<string, string>();
  private readonly statuses = new Map<string, RuntimeStatus>();
  private readonly qrCodes = new Map<string, string>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly closing = new Set<string>();
  private readonly handlers: Array<(message: IncomingMessage) => Promise<void>> = [];
  private readonly ownHandlers: Array<(message: OwnMessage) => Promise<void>> = [];
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly reconnectAttempts = new Map<string, number>();
  /** Textos que Kora está mandando ahora, por tenant (todavía sin id de WhatsApp). */
  private readonly sending = new Map<string, string[]>();
  private readonly sentIds = new Set<string>();
  private shuttingDown = false;

  async connect(tenantId: string, config: unknown): Promise<void> {
    const channelId = readChannelId(config);
    this.cancelReconnect(tenantId);
    const inflight = this.starting.get(tenantId);
    if (inflight) {
      await inflight;
      this.channelIds.set(tenantId, channelId);
      return;
    }

    const start = this.startClient(tenantId, channelId);
    this.starting.set(tenantId, start);
    try {
      await start;
    } finally {
      this.starting.delete(tenantId);
    }
  }

  async disconnect(tenantId: string): Promise<void> {
    this.cancelReconnect(tenantId);
    await this.destroyClient(tenantId);
    await this.persistStatus(tenantId, 'disconnected');
  }

  async sendMessage(tenantId: string, externalContactId: string, content: string): Promise<void> {
    const client = this.clients.get(tenantId);
    if (!client || this.statuses.get(tenantId) !== 'connected') {
      throw new Error('El cliente de WhatsApp no está conectado');
    }
    const inFlight = this.sending.get(tenantId) ?? [];
    inFlight.push(content);
    this.sending.set(tenantId, inFlight);
    try {
      const sent = await client.sendMessage(chatIdFor(externalContactId), content);
      this.rememberSent(sent?.id?._serialized);
    } finally {
      // Se demora para cubrir el evento de WhatsApp que llega justo después del envío.
      setTimeout(() => {
        const index = inFlight.indexOf(content);
        if (index >= 0) {
          inFlight.splice(index, 1);
        }
      }, OWN_MESSAGE_GRACE_MS).unref?.();
    }
  }

  async getStatus(tenantId: string): Promise<RuntimeStatus> {
    return this.statuses.get(tenantId) ?? 'disconnected';
  }

  onMessageReceived(handler: (message: IncomingMessage) => Promise<void>): void {
    this.handlers.push(handler);
  }

  /** Mensajes que el negocio mandó desde su teléfono, no desde Kora. */
  onOwnMessage(handler: (message: OwnMessage) => Promise<void>): void {
    this.ownHandlers.push(handler);
  }

  /**
   * Vuelve a levantar las sesiones que estaban activas antes de un reinicio. Sin esto, cada
   * actualización del servidor dejaba a todos los clientes sin WhatsApp hasta reconectar a mano.
   * De a una: cada sesión abre un Chromium.
   */
  async restoreSessions(): Promise<void> {
    const channels = await prisma.channel.findMany({
      where: { type: 'whatsapp', status: { in: ['connected', 'error'] } },
      select: { id: true, tenantId: true },
    });
    for (const channel of channels) {
      if (this.shuttingDown) {
        return;
      }
      // Si alguien ya la conectó a mano mientras tanto, no se toca.
      if (this.clients.has(channel.tenantId) || this.starting.has(channel.tenantId)) {
        continue;
      }
      try {
        await this.connect(channel.tenantId, { channelId: channel.id });
      } catch (error) {
        console.error(`No se pudo restaurar WhatsApp de ${channel.tenantId}`, error);
        this.scheduleReconnect(channel.tenantId);
      }
    }
  }

  async getQrDataUrl(tenantId: string): Promise<string | null> {
    const status = this.statuses.get(tenantId);
    if (status && status !== 'pending_qr') {
      return null;
    }
    const cached = this.qrCodes.get(tenantId);
    if (cached) {
      return cached;
    }
    return readQr(tenantId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const tenantId of [...this.reconnectTimers.keys()]) {
      this.cancelReconnect(tenantId);
    }
    // No se guarda `disconnected`: ese estado es solo para quien desconectó a propósito, y
    // restoreSessions() necesita saber qué sesiones tiene que volver a levantar.
    await Promise.all([...this.clients.keys()].map((tenantId) => this.destroyClient(tenantId)));
  }

  private async startClient(tenantId: string, channelId: string): Promise<void> {
    this.channelIds.set(tenantId, channelId);
    const existing = this.clients.get(tenantId);
    const status = this.statuses.get(tenantId);
    if (
      existing &&
      (status === 'connected' || status === 'pending_qr') &&
      this.canReuse(existing)
    ) {
      return;
    }
    if (existing) {
      await this.destroyClient(tenantId);
      this.channelIds.set(tenantId, channelId);
    }

    const dataPath = sessionDataPath(tenantId);
    await mkdir(dataPath, { recursive: true });
    await clearChromiumLocks(dataPath);

    const client = new WhatsApp.Client({
      authStrategy: new WhatsApp.LocalAuth({ dataPath }),
      puppeteer: {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      },
    });

    this.clients.set(tenantId, client);
    this.statuses.set(tenantId, 'disconnected');
    this.bindClient(client, tenantId);

    try {
      await client.initialize();
    } catch (error) {
      await this.destroyClient(tenantId);
      this.channelIds.set(tenantId, channelId);
      await this.persistStatus(tenantId, 'error');
      throw error;
    }
  }

  private canReuse(client: WhatsApp.Client): boolean {
    if (!client.pupBrowser) {
      return true;
    }
    return client.pupBrowser.connected;
  }

  private bindClient(client: WhatsApp.Client, tenantId: string): void {
    client.on('qr', (qr: string) => {
      void this.onQr(tenantId, qr).catch((error: unknown) => {
        console.error('No se pudo procesar el QR de WhatsApp', error);
      });
    });

    client.on('ready', () => {
      this.reconnectAttempts.delete(tenantId);
      void this.persistStatus(tenantId, 'connected').catch((error: unknown) => {
        console.error('No se pudo marcar WhatsApp como conectado', error);
      });
    });

    client.on('auth_failure', () => {
      void this.persistStatus(tenantId, 'error').catch((error: unknown) => {
        console.error('No se pudo marcar el fallo de autenticación de WhatsApp', error);
      });
    });

    client.on('disconnected', (reason: WhatsApp.WAState | 'LOGOUT') => {
      if (this.closing.has(tenantId) || this.clients.get(tenantId) !== client) {
        return;
      }
      const status = statusForDisconnect(String(reason));
      void (async () => {
        try {
          await this.persistStatus(tenantId, status);
          if (status === 'error') {
            await this.destroyClient(tenantId);
            this.scheduleReconnect(tenantId);
          } else {
            // Cerraron la sesión desde el teléfono: solo se arregla escaneando el QR de nuevo.
            await notifyChannelDown(tenantId, 'WhatsApp');
          }
        } catch (error) {
          console.error('No se pudo actualizar el estado de WhatsApp', error);
        }
      })();
    });

    client.on('message', (message: WhatsApp.Message) => {
      void this.handleIncoming(tenantId, message).catch((error: unknown) => {
        console.error('No se pudo procesar un mensaje de WhatsApp', error);
      });
    });

    client.on('message_create', (message: WhatsApp.Message) => {
      if (!message.fromMe) {
        return;
      }
      void this.handleOwnMessage(tenantId, message).catch((error: unknown) => {
        console.error('No se pudo procesar un mensaje propio de WhatsApp', error);
      });
    });
  }

  private async onQr(tenantId: string, qr: string): Promise<void> {
    const dataUrl = await toDataURL(qr);
    this.qrCodes.set(tenantId, dataUrl);
    this.statuses.set(tenantId, 'pending_qr');
    try {
      await saveQr(tenantId, dataUrl);
    } catch (error) {
      console.error('No se pudo guardar el QR de WhatsApp en Redis', error);
    }
    await this.writeStatus(tenantId, 'pending_qr');
  }

  private async persistStatus(tenantId: string, status: RuntimeStatus): Promise<void> {
    this.statuses.set(tenantId, status);
    if (status !== 'pending_qr') {
      this.qrCodes.delete(tenantId);
      try {
        await clearQr(tenantId);
      } catch (error) {
        console.error('No se pudo borrar el QR de WhatsApp en Redis', error);
      }
    }
    await this.writeStatus(tenantId, status);
  }

  private async writeStatus(tenantId: string, status: RuntimeStatus): Promise<void> {
    const channelId = this.channelIds.get(tenantId);
    if (!channelId) {
      return;
    }
    await prisma.channel.updateMany({
      where: { id: channelId, tenantId },
      data: { status },
    });
  }

  private async handleIncoming(tenantId: string, message: WhatsApp.Message): Promise<void> {
    if (message.fromMe || message.isStatus || !isPersonChat(message.from)) {
      return;
    }
    const incoming = await this.toMessage(tenantId, message, message.from);
    if (!incoming) {
      return;
    }
    incoming.contactName = await this.profileName(message);
    for (const handler of this.handlers) {
      try {
        await handler(incoming);
      } catch (error) {
        console.error('Error en el handler de mensajes de WhatsApp', error);
      }
    }
  }

  private async handleOwnMessage(tenantId: string, message: WhatsApp.Message): Promise<void> {
    if (message.isStatus || !isPersonChat(message.to)) {
      return;
    }
    const id = message.id._serialized;
    if (this.sentIds.has(id) || this.sending.get(tenantId)?.includes(message.body ?? '')) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, OWN_MESSAGE_GRACE_MS));
    if (this.sentIds.has(id)) {
      return;
    }
    const own = await this.toMessage(tenantId, message, message.to);
    if (!own) {
      return;
    }
    for (const handler of this.ownHandlers) {
      await handler(own);
    }
  }

  private async toMessage(
    tenantId: string,
    message: WhatsApp.Message,
    chatId: string,
  ): Promise<IncomingMessage | null> {
    const channelId = this.channelIds.get(tenantId);
    const contentType = contentTypeOf(message);
    if (!channelId || !contentType) {
      return null;
    }
    return {
      tenantId,
      channelId,
      externalContactId: contactIdFromChat(chatId, await this.phoneChatId(tenantId, chatId)),
      content: readableBody(message, contentType),
      contentType,
      externalMessageId: message.id._serialized,
      receivedAt: new Date(message.timestamp * 1000),
    };
  }

  /** Teléfono detrás de un id privado (`@lid`), si WhatsApp lo informa. */
  private async phoneChatId(tenantId: string, chatId: string): Promise<string | null> {
    if (!chatId.endsWith('@lid')) {
      return null;
    }
    // No todas las versiones de whatsapp-web.js traen este método (ni sus tipos).
    const client = this.clients.get(tenantId) as unknown as
      | { getContactLidAndPhone?: (ids: string[]) => Promise<Array<{ pn?: string }>> }
      | undefined;
    if (typeof client?.getContactLidAndPhone !== 'function') {
      return null;
    }
    try {
      const [match] = await client.getContactLidAndPhone([chatId]);
      return match?.pn ?? null;
    } catch {
      return null;
    }
  }

  private async profileName(message: WhatsApp.Message): Promise<string | undefined> {
    try {
      const contact = await message.getContact();
      return (contact.name || contact.pushname || '').trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private rememberSent(id: string | undefined): void {
    if (!id) {
      return;
    }
    this.sentIds.add(id);
    if (this.sentIds.size > MAX_REMEMBERED_SENT_IDS) {
      const oldest = this.sentIds.values().next().value;
      if (oldest) {
        this.sentIds.delete(oldest);
      }
    }
  }

  private cancelReconnect(tenantId: string): void {
    const timer = this.reconnectTimers.get(tenantId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(tenantId);
    }
  }

  private scheduleReconnect(tenantId: string): void {
    const channelId = this.channelIds.get(tenantId);
    if (this.shuttingDown || !channelId || this.reconnectTimers.has(tenantId)) {
      return;
    }
    const attempt = this.reconnectAttempts.get(tenantId) ?? 0;
    this.reconnectAttempts.set(tenantId, attempt + 1);
    if (attempt === ALERT_AFTER_ATTEMPTS) {
      void notifyChannelDown(tenantId, 'WhatsApp');
    }
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(tenantId);
      this.connect(tenantId, { channelId }).catch((error: unknown) => {
        console.error(`Falló la reconexión de WhatsApp de ${tenantId}`, error);
        this.scheduleReconnect(tenantId);
      });
    }, delay);
    timer.unref?.();
    this.reconnectTimers.set(tenantId, timer);
  }

  private async destroyClient(tenantId: string): Promise<void> {
    const client = this.clients.get(tenantId);
    this.clients.delete(tenantId);
    this.qrCodes.delete(tenantId);
    if (!client) {
      return;
    }
    this.closing.add(tenantId);
    try {
      await client.destroy();
    } catch (error) {
      console.error('No se pudo destruir el cliente de WhatsApp', error);
    } finally {
      this.closing.delete(tenantId);
    }
  }
}

export const whatsAppAdapter = new WhatsAppAdapter();
