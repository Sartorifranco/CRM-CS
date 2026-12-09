import { mkdir, readdir, rename, rm, stat } from 'fs/promises';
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

/** Carpeta de la sesión de un número. Antes había una por empresa, nombrada con el tenantId. */
function sessionDataPath(id: string): string {
  if (!/^[-_\w]+$/.test(id)) {
    throw new Error('id inválido para la sesión de WhatsApp');
  }
  const dataPath = path.resolve(SESSIONS_ROOT, id);
  const relative = path.relative(SESSIONS_ROOT, dataPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('id inválido para la sesión de WhatsApp');
  }
  return dataPath;
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Con un solo número por empresa la sesión se guardaba en `whatsapp-sessions/<tenantId>`. El
 * primer WhatsApp de la empresa la hereda, así no hay que volver a escanear el QR al actualizar.
 */
async function adoptLegacySession(tenantId: string, channelId: string): Promise<void> {
  const target = sessionDataPath(channelId);
  const legacy = sessionDataPath(tenantId);
  if ((await exists(target)) || !(await exists(legacy))) {
    return;
  }
  const first = await prisma.channel.findFirst({
    where: { tenantId, type: 'whatsapp' },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  if (first?.id === channelId) {
    await rename(legacy, target);
  }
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

/**
 * Una sesión de whatsapp-web.js por número (canal). Una empresa puede tener varios números
 * (ventas, administración…): todo el estado interno va por `channelId`, y cada canal recuerda de
 * qué empresa es.
 */
export class WhatsAppAdapter implements ChannelAdapter {
  readonly type = 'whatsapp' as const;

  private readonly clients = new Map<string, WhatsApp.Client>();
  /** channelId → tenantId */
  private readonly tenants = new Map<string, string>();
  private readonly statuses = new Map<string, RuntimeStatus>();
  private readonly qrCodes = new Map<string, string>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly closing = new Set<string>();
  private readonly handlers: Array<(message: IncomingMessage) => Promise<void>> = [];
  private readonly ownHandlers: Array<(message: OwnMessage) => Promise<void>> = [];
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly reconnectAttempts = new Map<string, number>();
  /** Textos que se están mandando ahora por cada número (todavía sin id de WhatsApp). */
  private readonly sending = new Map<string, string[]>();
  private readonly sentIds = new Set<string>();
  private shuttingDown = false;

  async connect(tenantId: string, config: unknown): Promise<void> {
    const channelId = readChannelId(config);
    this.tenants.set(channelId, tenantId);
    this.cancelReconnect(channelId);
    const inflight = this.starting.get(channelId);
    if (inflight) {
      await inflight;
      return;
    }

    const start = this.startClient(tenantId, channelId);
    this.starting.set(channelId, start);
    try {
      await start;
    } finally {
      this.starting.delete(channelId);
    }
  }

  /** Desconecta todos los números de la empresa. */
  async disconnect(tenantId: string): Promise<void> {
    for (const channelId of this.channelsOf(tenantId)) {
      await this.disconnectChannel(channelId);
    }
  }

  async disconnectChannel(channelId: string): Promise<void> {
    this.cancelReconnect(channelId);
    await this.destroyClient(channelId);
    await this.persistStatus(channelId, 'disconnected');
  }

  /**
   * Manda por el primer número conectado de la empresa. Para responder una conversación usar
   * sendFromChannel: el cliente tiene que recibir la respuesta del mismo número al que escribió.
   */
  async sendMessage(tenantId: string, externalContactId: string, content: string): Promise<void> {
    const channelId = this.channelsOf(tenantId).find((id) => this.statuses.get(id) === 'connected');
    if (!channelId) {
      throw new Error('El cliente de WhatsApp no está conectado');
    }
    await this.sendFromChannel(channelId, externalContactId, content);
  }

  async sendFromChannel(channelId: string, externalContactId: string, content: string): Promise<void> {
    const client = this.clients.get(channelId);
    if (!client || this.statuses.get(channelId) !== 'connected') {
      throw new Error('El cliente de WhatsApp no está conectado');
    }
    const inFlight = this.sending.get(channelId) ?? [];
    inFlight.push(content);
    this.sending.set(channelId, inFlight);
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

  /** `connected` si alguno de los números de la empresa lo está. */
  async getStatus(tenantId: string): Promise<RuntimeStatus> {
    const statuses = this.channelsOf(tenantId).map((id) => this.statuses.get(id) ?? 'disconnected');
    if (statuses.includes('connected')) {
      return 'connected';
    }
    return statuses[0] ?? 'disconnected';
  }

  async getChannelStatus(channelId: string): Promise<RuntimeStatus> {
    return this.statuses.get(channelId) ?? 'disconnected';
  }

  onMessageReceived(handler: (message: IncomingMessage) => Promise<void>): void {
    this.handlers.push(handler);
  }

  /** Mensajes que el negocio mandó desde su teléfono, no desde el CRM. */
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
      orderBy: { id: 'asc' },
      select: { id: true, tenantId: true },
    });
    for (const channel of channels) {
      if (this.shuttingDown) {
        return;
      }
      // Si alguien ya la conectó a mano mientras tanto, no se toca.
      if (this.clients.has(channel.id) || this.starting.has(channel.id)) {
        continue;
      }
      try {
        await this.connect(channel.tenantId, { channelId: channel.id });
      } catch (error) {
        console.error(`No se pudo restaurar el WhatsApp ${channel.id}`, error);
        this.scheduleReconnect(channel.id);
      }
    }
  }

  async getQrDataUrl(channelId: string): Promise<string | null> {
    const status = this.statuses.get(channelId);
    if (status && status !== 'pending_qr') {
      return null;
    }
    const cached = this.qrCodes.get(channelId);
    if (cached) {
      return cached;
    }
    return readQr(channelId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const channelId of [...this.reconnectTimers.keys()]) {
      this.cancelReconnect(channelId);
    }
    // No se guarda `disconnected`: ese estado es solo para quien desconectó a propósito, y
    // restoreSessions() necesita saber qué sesiones tiene que volver a levantar.
    await Promise.all([...this.clients.keys()].map((channelId) => this.destroyClient(channelId)));
  }

  private channelsOf(tenantId: string): string[] {
    return [...this.tenants.entries()]
      .filter(([, owner]) => owner === tenantId)
      .map(([channelId]) => channelId)
      .sort();
  }

  private async startClient(tenantId: string, channelId: string): Promise<void> {
    const existing = this.clients.get(channelId);
    const status = this.statuses.get(channelId);
    if (
      existing &&
      (status === 'connected' || status === 'pending_qr') &&
      this.canReuse(existing)
    ) {
      return;
    }
    if (existing) {
      await this.destroyClient(channelId);
    }

    await adoptLegacySession(tenantId, channelId);
    const dataPath = sessionDataPath(channelId);
    await mkdir(dataPath, { recursive: true });
    await clearChromiumLocks(dataPath);

    const client = new WhatsApp.Client({
      authStrategy: new WhatsApp.LocalAuth({ dataPath }),
      puppeteer: {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      },
    });

    this.clients.set(channelId, client);
    this.statuses.set(channelId, 'disconnected');
    this.bindClient(client, channelId);

    try {
      await client.initialize();
    } catch (error) {
      await this.destroyClient(channelId);
      await this.persistStatus(channelId, 'error');
      throw error;
    }
  }

  private canReuse(client: WhatsApp.Client): boolean {
    if (!client.pupBrowser) {
      return true;
    }
    return client.pupBrowser.connected;
  }

  private bindClient(client: WhatsApp.Client, channelId: string): void {
    client.on('qr', (qr: string) => {
      void this.onQr(channelId, qr).catch((error: unknown) => {
        console.error('No se pudo procesar el QR de WhatsApp', error);
      });
    });

    client.on('ready', () => {
      this.reconnectAttempts.delete(channelId);
      void this.persistStatus(channelId, 'connected').catch((error: unknown) => {
        console.error('No se pudo marcar WhatsApp como conectado', error);
      });
    });

    client.on('auth_failure', () => {
      void this.persistStatus(channelId, 'error').catch((error: unknown) => {
        console.error('No se pudo marcar el fallo de autenticación de WhatsApp', error);
      });
    });

    client.on('disconnected', (reason: WhatsApp.WAState | 'LOGOUT') => {
      if (this.closing.has(channelId) || this.clients.get(channelId) !== client) {
        return;
      }
      const status = statusForDisconnect(String(reason));
      void (async () => {
        try {
          await this.persistStatus(channelId, status);
          if (status === 'error') {
            await this.destroyClient(channelId);
            this.scheduleReconnect(channelId);
          } else {
            // Cerraron la sesión desde el teléfono: solo se arregla escaneando el QR de nuevo.
            await this.alertDown(channelId);
          }
        } catch (error) {
          console.error('No se pudo actualizar el estado de WhatsApp', error);
        }
      })();
    });

    client.on('message', (message: WhatsApp.Message) => {
      void this.handleIncoming(channelId, message).catch((error: unknown) => {
        console.error('No se pudo procesar un mensaje de WhatsApp', error);
      });
    });

    client.on('message_create', (message: WhatsApp.Message) => {
      if (!message.fromMe) {
        return;
      }
      void this.handleOwnMessage(channelId, message).catch((error: unknown) => {
        console.error('No se pudo procesar un mensaje propio de WhatsApp', error);
      });
    });
  }

  private async alertDown(channelId: string): Promise<void> {
    const tenantId = this.tenants.get(channelId);
    if (!tenantId) {
      return;
    }
    const channel = await prisma.channel
      .findFirst({ where: { id: channelId, tenantId }, select: { name: true } })
      .catch(() => null);
    const name = channel?.name?.trim();
    await notifyChannelDown(tenantId, name ? `WhatsApp (${name})` : 'WhatsApp');
  }

  private async onQr(channelId: string, qr: string): Promise<void> {
    const dataUrl = await toDataURL(qr);
    this.qrCodes.set(channelId, dataUrl);
    this.statuses.set(channelId, 'pending_qr');
    try {
      await saveQr(channelId, dataUrl);
    } catch (error) {
      console.error('No se pudo guardar el QR de WhatsApp en Redis', error);
    }
    await this.writeStatus(channelId, 'pending_qr');
  }

  private async persistStatus(channelId: string, status: RuntimeStatus): Promise<void> {
    this.statuses.set(channelId, status);
    if (status !== 'pending_qr') {
      this.qrCodes.delete(channelId);
      try {
        await clearQr(channelId);
      } catch (error) {
        console.error('No se pudo borrar el QR de WhatsApp en Redis', error);
      }
    }
    await this.writeStatus(channelId, status);
  }

  private async writeStatus(channelId: string, status: RuntimeStatus): Promise<void> {
    const tenantId = this.tenants.get(channelId);
    if (!tenantId) {
      return;
    }
    await prisma.channel.updateMany({
      where: { id: channelId, tenantId },
      data: { status },
    });
  }

  private async handleIncoming(channelId: string, message: WhatsApp.Message): Promise<void> {
    if (message.fromMe || message.isStatus || !isPersonChat(message.from)) {
      return;
    }
    const incoming = await this.toMessage(channelId, message, message.from);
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

  private async handleOwnMessage(channelId: string, message: WhatsApp.Message): Promise<void> {
    if (message.isStatus || !isPersonChat(message.to)) {
      return;
    }
    const id = message.id._serialized;
    if (this.sentIds.has(id) || this.sending.get(channelId)?.includes(message.body ?? '')) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, OWN_MESSAGE_GRACE_MS));
    if (this.sentIds.has(id)) {
      return;
    }
    const own = await this.toMessage(channelId, message, message.to);
    if (!own) {
      return;
    }
    for (const handler of this.ownHandlers) {
      await handler(own);
    }
  }

  private async toMessage(
    channelId: string,
    message: WhatsApp.Message,
    chatId: string,
  ): Promise<IncomingMessage | null> {
    const tenantId = this.tenants.get(channelId);
    const contentType = contentTypeOf(message);
    if (!tenantId || !contentType) {
      return null;
    }
    return {
      tenantId,
      channelId,
      externalContactId: contactIdFromChat(chatId, await this.phoneChatId(channelId, chatId)),
      content: readableBody(message, contentType),
      contentType,
      externalMessageId: message.id._serialized,
      receivedAt: new Date(message.timestamp * 1000),
    };
  }

  /** Teléfono detrás de un id privado (`@lid`), si WhatsApp lo informa. */
  private async phoneChatId(channelId: string, chatId: string): Promise<string | null> {
    if (!chatId.endsWith('@lid')) {
      return null;
    }
    // No todas las versiones de whatsapp-web.js traen este método (ni sus tipos).
    const client = this.clients.get(channelId) as unknown as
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

  private cancelReconnect(channelId: string): void {
    const timer = this.reconnectTimers.get(channelId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(channelId);
    }
  }

  private scheduleReconnect(channelId: string): void {
    const tenantId = this.tenants.get(channelId);
    if (this.shuttingDown || !tenantId || this.reconnectTimers.has(channelId)) {
      return;
    }
    const attempt = this.reconnectAttempts.get(channelId) ?? 0;
    this.reconnectAttempts.set(channelId, attempt + 1);
    if (attempt === ALERT_AFTER_ATTEMPTS) {
      void this.alertDown(channelId);
    }
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(channelId);
      this.connect(tenantId, { channelId }).catch((error: unknown) => {
        console.error(`Falló la reconexión del WhatsApp ${channelId}`, error);
        this.scheduleReconnect(channelId);
      });
    }, delay);
    timer.unref?.();
    this.reconnectTimers.set(channelId, timer);
  }

  private async destroyClient(channelId: string): Promise<void> {
    const client = this.clients.get(channelId);
    this.clients.delete(channelId);
    this.qrCodes.delete(channelId);
    if (!client) {
      return;
    }
    this.closing.add(channelId);
    try {
      await client.destroy();
    } catch (error) {
      console.error('No se pudo destruir el cliente de WhatsApp', error);
    } finally {
      this.closing.delete(channelId);
    }
  }
}

export const whatsAppAdapter = new WhatsAppAdapter();
