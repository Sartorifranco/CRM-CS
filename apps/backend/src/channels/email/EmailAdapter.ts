import { ImapFlow, AuthenticationFailure } from 'imapflow';
import { simpleParser, type ParsedMail } from 'mailparser';
import { createTransport } from 'nodemailer';
import type { ChannelAdapter, IncomingMessage } from '../types';
import { prisma } from '../../db/prisma';
import {
  isQueueUnavailable,
  scheduleEmailPoll,
  unscheduleEmailPoll,
  type EmailPollConfig,
  type EmailPollJobData,
} from '../../queues/email';
import { decryptSecret, encryptSecret } from '../../lib/secrets';
import { isAutomatedEmail } from './automated';
import { resolveMailHost, type MailTarget } from './mail-host';

type ChannelRuntimeStatus = 'disconnected' | 'pending_qr' | 'connected' | 'error';

const IMAP_CONNECTION_TIMEOUT_MS = 8_000;
const IMAP_SOCKET_TIMEOUT_MS = 20_000;
const SMTP_VERIFY_TIMEOUT_MS = 10_000;
const MAX_MESSAGES_PER_POLL = 25;
const DEFAULT_SUBJECT = 'Re: tu consulta';

export class EmailChannelError extends Error {
  readonly code: 'invalid_email_config' | 'imap_connection_failed' | 'smtp_connection_failed';

  constructor(
    code: 'invalid_email_config' | 'imap_connection_failed' | 'smtp_connection_failed',
    message: string,
  ) {
    super(message);
    this.name = 'EmailChannelError';
    this.code = code;
  }
}

interface MailboxCursor {
  startUid: number;
  uidValidity: string;
}

interface ParsedInbound {
  uid: number;
  message: IncomingMessage | null;
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new EmailChannelError('invalid_email_config', message);
  }
  return value as Record<string, unknown>;
}

function readText(source: Record<string, unknown>, field: string, maxLength: number): string {
  const value = source[field];
  if (typeof value !== 'string' || value.trim() === '' || /[\r\n]/.test(value) || value.trim().length > maxLength) {
    throw new EmailChannelError('invalid_email_config', `${field} es inválido`);
  }
  return value.trim();
}

function readPort(source: Record<string, unknown>, field: string): number {
  const value = source[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new EmailChannelError('invalid_email_config', `${field} tiene que ser un puerto entre 1 y 65535`);
  }
  return value;
}

export function readEmailCredentials(config: unknown): EmailPollConfig {
  const source = asRecord(config, 'La config de email tiene que ser un objeto');
  return {
    imapHost: readText(source, 'imapHost', 253),
    imapPort: readPort(source, 'imapPort'),
    smtpHost: readText(source, 'smtpHost', 253),
    smtpPort: readPort(source, 'smtpPort'),
    user: readText(source, 'user', 320),
    password: readSecret(source),
  };
}

function readSecret(source: Record<string, unknown>): string {
  const value = source.password;
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024 || /[\r\n]/.test(value)) {
    throw new EmailChannelError('invalid_email_config', 'password es inválido');
  }
  return decryptSecret(value);
}

function readChannelId(config: unknown): string {
  const source = asRecord(config, 'La config de email tiene que ser un objeto');
  const channelId = source.channelId;
  if (typeof channelId !== 'string' || channelId.trim() === '' || /[\r\n]/.test(channelId)) {
    throw new EmailChannelError('invalid_email_config', 'La config de email tiene que incluir channelId');
  }
  return channelId.trim();
}

// Un solo texto para "no resuelve", "rechazó", "timeout" y "host no permitido":
// si se distinguieran, el endpoint serviría para mapear qué puertos están abiertos.
const IMAP_CONNECTION_FAILED = 'No se pudo conectar al servidor IMAP. Revisá el host y el puerto.';
const SMTP_CONNECTION_FAILED = 'No se pudo conectar al servidor de envío (SMTP). Revisá el host y el puerto.';

function imapFailureMessage(error: unknown): string {
  if (error instanceof AuthenticationFailure) {
    return 'Usuario o contraseña IMAP inválidos';
  }
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code ?? '') : '';
  const message = error instanceof Error ? error.message : '';
  if (/auth/i.test(message) || code === 'EAUTH') {
    return 'Usuario o contraseña IMAP inválidos';
  }
  return IMAP_CONNECTION_FAILED;
}

function smtpFailureMessage(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code ?? '') : '';
  const responseCode =
    typeof error === 'object' && error !== null && 'responseCode' in error
      ? Number((error as { responseCode?: unknown }).responseCode)
      : NaN;
  if (code === 'EAUTH' || responseCode === 535) {
    return 'El servidor de envío rechazó el usuario o la contraseña. Si usás Gmail o Yahoo, usá una contraseña de aplicación.';
  }
  return SMTP_CONNECTION_FAILED;
}

async function mailTarget(host: string, protocol: 'imap' | 'smtp'): Promise<MailTarget> {
  try {
    return await resolveMailHost(host);
  } catch {
    throw protocol === 'imap'
      ? new EmailChannelError('imap_connection_failed', IMAP_CONNECTION_FAILED)
      : new EmailChannelError('smtp_connection_failed', SMTP_CONNECTION_FAILED);
  }
}

async function createSmtpTransport(
  config: EmailPollConfig,
  timeouts: { connection: number; greeting: number; socket: number },
) {
  const target = await mailTarget(config.smtpHost, 'smtp');
  return createTransport({
    host: target.address,
    port: config.smtpPort,
    secure: config.smtpPort === 465,
    tls: target.servername ? { servername: target.servername } : undefined,
    auth: {
      user: config.user,
      pass: config.password,
    },
    connectionTimeout: timeouts.connection,
    greetingTimeout: timeouts.greeting,
    socketTimeout: timeouts.socket,
  });
}

function plainBody(parsed: ParsedMail): string {
  if (parsed.text && parsed.text.trim()) {
    return parsed.text.trim();
  }
  if (typeof parsed.html === 'string' && parsed.html.trim()) {
    return parsed.html
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return '';
}

function senderAddress(parsed: ParsedMail): string | null {
  const address = parsed.from?.value.find((entry) => entry.address)?.address;
  if (!address) {
    return null;
  }
  return address.trim().toLowerCase();
}

function senderName(parsed: ParsedMail): string | undefined {
  return parsed.from?.value.find((entry) => entry.address)?.name?.trim() || undefined;
}

function asDate(value: Date | string | undefined): Date | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return undefined;
}

function externalMessageId(messageId: string | undefined, uid: number): string {
  const trimmed = messageId?.trim();
  if (trimmed) {
    return trimmed;
  }
  return `imap-uid-${uid}`;
}

function subjectLine(raw: string | undefined): string {
  if (!raw) {
    return DEFAULT_SUBJECT;
  }
  const clean = raw.replace(/[\r\n]+/g, ' ').replace(/^re:\s*/i, '').trim();
  if (!clean) {
    return DEFAULT_SUBJECT;
  }
  return `Re: ${clean}`;
}

function outboundSubject(override: string | undefined, threadSubject: string | undefined): string {
  if (override === undefined) {
    return subjectLine(threadSubject);
  }
  const clean = override.replace(/[\r\n]+/g, ' ').trim();
  return clean || DEFAULT_SUBJECT;
}

function assertRecipient(value: string): string {
  const email = value.trim();
  if (email.length > 320 || /[\r\n]/.test(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('La dirección de email de destino es inválida');
  }
  return email;
}

function loginKey(config: EmailPollConfig): string {
  return JSON.stringify([config.imapHost, config.imapPort, config.user, config.password]);
}

function uidList(value: number[] | false | undefined): number[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((uid) => Number.isInteger(uid) && uid > 0);
}

export class EmailAdapter implements ChannelAdapter {
  readonly type = 'email' as const;

  private readonly configs = new Map<string, EmailPollConfig>();
  private readonly channelIds = new Map<string, string>();
  private readonly statuses = new Map<string, ChannelRuntimeStatus>();
  private readonly processedUids = new Map<string, Set<number>>();
  private readonly subjects = new Map<string, Map<string, string>>();
  private readonly polling = new Set<string>();
  private readonly epochs = new Map<string, number>();
  private readonly freshLogins = new Map<string, MailboxCursor>();
  private readonly handlers: Array<(message: IncomingMessage) => Promise<void>> = [];

  async checkImap(tenantId: string, config: unknown): Promise<void> {
    const credentials = readEmailCredentials(config);
    try {
      const cursor = await this.probeImap(credentials);
      this.freshLogins.set(loginKey(credentials), cursor);
    } catch (error) {
      const hadSession = this.channelIds.has(tenantId);
      this.bumpEpoch(tenantId);
      this.configs.delete(tenantId);
      this.statuses.set(tenantId, 'error');
      if (hadSession) {
        await this.stopPollingQuietly(tenantId);
      }
      if (error instanceof EmailChannelError) {
        throw error;
      }
      throw new EmailChannelError('imap_connection_failed', imapFailureMessage(error));
    }
  }

  /**
   * Prueba IMAP sin efectos sobre el tenant (para "Probar conexión"). A diferencia de checkImap,
   * un fallo acá no corta la sesión de email que el tenant ya tenga conectada.
   */
  async testImap(config: unknown): Promise<void> {
    const credentials = readEmailCredentials(config);
    try {
      await this.probeImap(credentials);
    } catch (error) {
      if (error instanceof EmailChannelError) {
        throw error;
      }
      throw new EmailChannelError('imap_connection_failed', imapFailureMessage(error));
    }
  }

  async checkSmtp(config: unknown): Promise<void> {
    const credentials = readEmailCredentials(config);
    const transport = await createSmtpTransport(credentials, {
      connection: SMTP_VERIFY_TIMEOUT_MS,
      greeting: SMTP_VERIFY_TIMEOUT_MS,
      socket: SMTP_VERIFY_TIMEOUT_MS,
    });
    try {
      await transport.verify();
    } catch (error) {
      if (error instanceof EmailChannelError) {
        throw error;
      }
      throw new EmailChannelError('smtp_connection_failed', smtpFailureMessage(error));
    } finally {
      transport.close();
    }
  }

  discardLogin(config: unknown): void {
    try {
      this.freshLogins.delete(loginKey(readEmailCredentials(config)));
    } catch {
      // La config no era válida y no quedó un login en espera.
    }
  }

  async connect(tenantId: string, config: unknown): Promise<void> {
    const credentials = readEmailCredentials(config);
    const channelId = readChannelId(config);
    this.bumpEpoch(tenantId);
    this.channelIds.set(tenantId, channelId);

    let cursor: MailboxCursor;
    try {
      cursor = await this.openMailbox(credentials);
    } catch (error) {
      this.configs.delete(tenantId);
      const failure =
        error instanceof EmailChannelError
          ? error
          : new EmailChannelError('imap_connection_failed', imapFailureMessage(error));
      await this.tryWriteStatus(tenantId, 'error');
      await this.stopPollingQuietly(tenantId);
      throw failure;
    }

    this.configs.set(tenantId, credentials);
    await this.writeStatus(tenantId, 'connected');
    await scheduleEmailPoll({
      tenantId,
      channelId,
      startUid: cursor.startUid,
      uidValidity: cursor.uidValidity,
      // La tarea programada vive en Redis: la contraseña tampoco va ahí en texto plano.
      config: { ...credentials, password: encryptSecret(credentials.password) },
    });
  }

  async disconnect(tenantId: string): Promise<void> {
    this.bumpEpoch(tenantId);
    await unscheduleEmailPoll(tenantId);
    this.configs.delete(tenantId);
    this.clearTenantMemory(tenantId);
    await this.writeStatus(tenantId, 'disconnected');
    this.channelIds.delete(tenantId);
  }

  /**
   * Carga las credenciales SMTP del canal conectado si este proceso todavía
   * no las tiene en memoria (el worker de campañas no hace el polling IMAP).
   */
  async ensureConnectedSmtp(tenantId: string): Promise<void> {
    const channel = await prisma.channel.findFirst({
      where: { tenantId, type: 'email', status: 'connected' },
      orderBy: { id: 'asc' },
    });
    if (!channel) {
      throw new Error('El canal de email no está conectado');
    }
    if (this.configs.has(tenantId)) {
      return;
    }
    const credentials = readEmailCredentials(channel.config);
    this.configs.set(tenantId, credentials);
    this.channelIds.set(tenantId, channel.id);
  }

  async sendMessage(
    tenantId: string,
    externalContactId: string,
    content: string,
    subjectOverride?: string,
  ): Promise<void> {
    const config = this.configs.get(tenantId);
    if (!config) {
      throw new Error('El canal de email no está conectado');
    }
    const to = assertRecipient(externalContactId).toLowerCase();
    const subject = outboundSubject(subjectOverride, this.subjects.get(tenantId)?.get(to));
    const transport = await createSmtpTransport(config, {
      connection: IMAP_CONNECTION_TIMEOUT_MS,
      greeting: IMAP_CONNECTION_TIMEOUT_MS,
      socket: IMAP_SOCKET_TIMEOUT_MS,
    });
    try {
      await transport.sendMail({
        from: config.user,
        to,
        subject,
        text: content,
      });
    } finally {
      transport.close();
    }
  }

  async getStatus(tenantId: string): Promise<ChannelRuntimeStatus> {
    return this.statuses.get(tenantId) ?? 'disconnected';
  }

  onMessageReceived(handler: (message: IncomingMessage) => Promise<void>): void {
    this.handlers.push(handler);
  }

  async poll(job: EmailPollJobData): Promise<void> {
    const tenantId = job.tenantId;
    if (!tenantId || !job.channelId) {
      throw new Error('Job de email incompleto');
    }
    if (this.polling.has(tenantId)) {
      return;
    }

    const credentials = readEmailCredentials(job.config);
    this.configs.set(tenantId, credentials);
    this.channelIds.set(tenantId, job.channelId);
    const epoch = this.currentEpoch(tenantId);
    this.polling.add(tenantId);
    try {
      if (!(await this.isPollingAllowed(tenantId))) {
        return;
      }
      const incoming = await this.fetchNewMessages(tenantId, credentials, job, epoch);
      if (this.currentEpoch(tenantId) !== epoch || !(await this.isPollingAllowed(tenantId))) {
        return;
      }
      for (const message of incoming) {
        await this.dispatch(message);
      }
      if (this.currentEpoch(tenantId) !== epoch) {
        return;
      }
      if (this.statuses.get(tenantId) !== 'connected') {
        await this.writeStatus(tenantId, 'connected', { onlyIfActive: true });
      }
    } catch (error) {
      if (this.currentEpoch(tenantId) === epoch) {
        try {
          await this.writeStatus(tenantId, 'error', { onlyIfActive: true });
        } catch (writeError) {
          console.error('No se pudo marcar el canal de email en error', writeError);
        }
      }
      throw error;
    } finally {
      this.polling.delete(tenantId);
    }
  }

  private bumpEpoch(tenantId: string): void {
    this.epochs.set(tenantId, this.currentEpoch(tenantId) + 1);
  }

  private currentEpoch(tenantId: string): number {
    return this.epochs.get(tenantId) ?? 0;
  }

  private processedKey(tenantId: string, job: EmailPollJobData): string {
    return `${tenantId}:${job.uidValidity}:${job.startUid}`;
  }

  private processedSet(tenantId: string, job: EmailPollJobData): Set<number> {
    const key = this.processedKey(tenantId, job);
    const existing = this.processedUids.get(key);
    if (existing) {
      return existing;
    }
    const created = new Set<number>();
    this.processedUids.set(key, created);
    return created;
  }

  private clearTenantMemory(tenantId: string): void {
    const prefix = `${tenantId}:`;
    for (const key of this.processedUids.keys()) {
      if (key.startsWith(prefix)) {
        this.processedUids.delete(key);
      }
    }
    this.subjects.delete(tenantId);
  }

  private rememberSubject(tenantId: string, from: string, subject: string): void {
    const clean = subject.replace(/[\r\n]+/g, ' ').trim();
    if (!clean) {
      return;
    }
    const bySender = this.subjects.get(tenantId) ?? new Map<string, string>();
    bySender.set(from, clean);
    this.subjects.set(tenantId, bySender);
  }

  private async createClient(config: EmailPollConfig): Promise<ImapFlow> {
    const target = await mailTarget(config.imapHost, 'imap');
    const client = new ImapFlow({
      host: target.address,
      servername: target.servername,
      port: config.imapPort,
      secure: config.imapPort === 993,
      auth: {
        user: config.user,
        pass: config.password,
      },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: IMAP_CONNECTION_TIMEOUT_MS,
      greetingTimeout: IMAP_CONNECTION_TIMEOUT_MS,
      socketTimeout: IMAP_SOCKET_TIMEOUT_MS,
    });
    client.on('error', () => {
      // ImapFlow también emite 'error'. Sin listener, Node tumba el proceso.
    });
    return client;
  }

  private async closeClient(client: ImapFlow): Promise<void> {
    try {
      if (!client.isClosed && client.usable) {
        await client.logout();
        return;
      }
    } catch {
      // El cierre forzado cubre un logout fallido.
    }
    try {
      if (!client.isClosed) {
        client.close();
      }
    } catch {
      // La conexión ya estaba cerrada.
    }
  }

  private async openMailbox(config: EmailPollConfig): Promise<MailboxCursor> {
    const key = loginKey(config);
    const cached = this.freshLogins.get(key);
    if (cached) {
      this.freshLogins.delete(key);
      return cached;
    }
    return this.probeImap(config);
  }

  private async probeImap(config: EmailPollConfig): Promise<MailboxCursor> {
    const client = await this.createClient(config);
    try {
      await client.connect();
      const status = await client.status('INBOX', { uidNext: true, uidValidity: true });
      if (!status) {
        throw new EmailChannelError('imap_connection_failed', 'No se pudo abrir la bandeja INBOX');
      }
      const startUid = typeof status.uidNext === 'number' && status.uidNext > 0 ? status.uidNext : 1;
      const uidValidity = status.uidValidity !== undefined ? status.uidValidity.toString() : '0';
      return { startUid, uidValidity };
    } catch (error) {
      if (error instanceof EmailChannelError) {
        throw error;
      }
      throw new EmailChannelError('imap_connection_failed', imapFailureMessage(error));
    } finally {
      await this.closeClient(client);
    }
  }

  private async stopPollingQuietly(tenantId: string): Promise<void> {
    try {
      await unscheduleEmailPoll(tenantId);
    } catch (error) {
      if (!isQueueUnavailable(error)) {
        console.error('No se pudo detener el polling de email', error);
      }
    }
  }

  private async isPollingAllowed(tenantId: string): Promise<boolean> {
    const channelId = this.channelIds.get(tenantId);
    if (!channelId) {
      return false;
    }
    const current = await prisma.channel.findFirst({
      where: { id: channelId, tenantId, type: 'email' },
      select: { status: true },
    });
    return current !== null && current.status !== 'disconnected';
  }

  private async fetchNewMessages(
    tenantId: string,
    config: EmailPollConfig,
    job: EmailPollJobData,
    epoch: number,
  ): Promise<IncomingMessage[]> {
    const seen = this.processedSet(tenantId, job);
    const client = await this.createClient(config);
    let lock: { release(): void } | undefined;
    const parsed: ParsedInbound[] = [];
    try {
      await client.connect();
      lock = await client.getMailboxLock('INBOX');
      const startUid = Number.isInteger(job.startUid) && job.startUid > 0 ? job.startUid : 1;
      const listed = await client.search({ uid: `${startUid}:*`, seen: false }, { uid: true });
      if (!Array.isArray(listed)) {
        throw new Error('El servidor IMAP no devolvió la lista de mensajes nuevos');
      }
      const pending = uidList(listed).filter((uid) => !seen.has(uid)).slice(0, MAX_MESSAGES_PER_POLL);
      for (const uid of pending) {
        if (this.currentEpoch(tenantId) !== epoch) {
          return [];
        }
        parsed.push(await this.readMessage(client, tenantId, job.channelId, config, uid));
      }
      if (this.currentEpoch(tenantId) !== epoch) {
        return [];
      }
      const received = parsed.filter((entry) => entry.message);
      for (const entry of parsed) {
        seen.add(entry.uid);
        // Lo que Kora no toma (avisos automáticos) queda sin leer para el dueño de la casilla.
        if (!entry.message) {
          continue;
        }
        try {
          await client.messageFlagsAdd(entry.uid, ['\\Seen'], { uid: true });
        } catch (error) {
          console.error('No se pudo marcar un email como leído', error);
        }
      }
      return received.flatMap((entry) => (entry.message ? [entry.message] : []));
    } finally {
      if (lock) {
        try {
          lock.release();
        } catch {
          // El logout cierra la sesión igual.
        }
      }
      await this.closeClient(client);
    }
  }

  private async readMessage(
    client: ImapFlow,
    tenantId: string,
    channelId: string,
    config: EmailPollConfig,
    uid: number,
  ): Promise<ParsedInbound> {
    const fetched = await client.fetchOne(uid, { source: true, internalDate: true }, { uid: true });
    if (!fetched || !fetched.source) {
      return { uid, message: null };
    }
    let parsed: ParsedMail;
    try {
      parsed = await simpleParser(fetched.source);
    } catch (error) {
      console.error('No se pudo parsear un email', error);
      return { uid, message: null };
    }
    const from = senderAddress(parsed);
    if (!from || from === config.user.trim().toLowerCase()) {
      return { uid, message: null };
    }
    if (isAutomatedEmail(from, (name) => parsed.headers.get(name))) {
      return { uid, message: null };
    }
    if (parsed.subject) {
      this.rememberSubject(tenantId, from, parsed.subject);
    }
    const receivedAt = asDate(parsed.date) ?? asDate(fetched.internalDate) ?? new Date();
    return {
      uid,
      message: {
        tenantId,
        channelId,
        externalContactId: from,
        contactName: senderName(parsed),
        content: plainBody(parsed),
        externalMessageId: externalMessageId(parsed.messageId, uid),
        receivedAt,
      },
    };
  }

  private async dispatch(message: IncomingMessage): Promise<void> {
    for (const handler of this.handlers) {
      try {
        await handler(message);
      } catch (error) {
        console.error('Error en el handler de mensajes de email', error);
      }
    }
  }

  private async tryWriteStatus(tenantId: string, status: ChannelRuntimeStatus): Promise<void> {
    try {
      await this.writeStatus(tenantId, status);
    } catch (error) {
      console.error('No se pudo actualizar el estado del canal de email', error);
    }
  }

  private async writeStatus(
    tenantId: string,
    status: ChannelRuntimeStatus,
    options?: { onlyIfActive?: boolean },
  ): Promise<void> {
    this.statuses.set(tenantId, status);
    const channelId = this.channelIds.get(tenantId);
    if (!channelId) {
      return;
    }
    if (options?.onlyIfActive && status !== 'disconnected') {
      const current = await prisma.channel.findFirst({
        where: { id: channelId, tenantId },
        select: { status: true },
      });
      if (!current || current.status === 'disconnected') {
        return;
      }
    }
    await prisma.channel.updateMany({
      where: { id: channelId, tenantId },
      data: { status },
    });
  }
}

export const emailAdapter = new EmailAdapter();
