import { Prisma } from '@prisma/client';
import type { ChannelAdapter, IncomingMessage } from '../types';
import { prisma } from '../../db/prisma';

type RuntimeStatus = 'disconnected' | 'pending_qr' | 'connected' | 'error';

export const WEBCHAT_DEFAULT_GREETING = 'Hola, ¿en qué podemos ayudarte?';
export const WEBCHAT_DEFAULT_ACCENT = '#4f46e5';

const GREETING_MAX = 500;
const ACCENT_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export interface WebChatConfig {
  greeting: string;
  accentColor: string;
}

export class WebChatConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebChatConfigError';
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WebChatConfigError('La config del chat web tiene que ser un objeto');
  }
  return value as Record<string, unknown>;
}

function normalizeAccent(value: string): string {
  const hex = value.trim();
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    const red = hex[1] ?? '';
    const green = hex[2] ?? '';
    const blue = hex[3] ?? '';
    return `#${red}${red}${green}${green}${blue}${blue}`.toLowerCase();
  }
  return hex.toLowerCase();
}

export function readWebChatConfig(config: unknown): WebChatConfig {
  const source = asRecord(config);
  const greeting = typeof source.greeting === 'string' ? source.greeting.trim() : '';
  if (greeting.length > GREETING_MAX) {
    throw new WebChatConfigError('El mensaje de bienvenida es demasiado largo');
  }
  const accentRaw = typeof source.accentColor === 'string' ? source.accentColor.trim() : '';
  if (accentRaw && !ACCENT_PATTERN.test(accentRaw)) {
    throw new WebChatConfigError('El color de acento tiene que ser hexadecimal, por ejemplo #4f46e5');
  }
  return {
    greeting: greeting || WEBCHAT_DEFAULT_GREETING,
    accentColor: accentRaw ? normalizeAccent(accentRaw) : WEBCHAT_DEFAULT_ACCENT,
  };
}

/** Lee la config guardada. Si está vacía o rota, devuelve los valores por defecto. */
export function readStoredWebChatConfig(config: unknown): WebChatConfig {
  try {
    return readWebChatConfig(config);
  } catch {
    return {
      greeting: WEBCHAT_DEFAULT_GREETING,
      accentColor: WEBCHAT_DEFAULT_ACCENT,
    };
  }
}

export class WebChatAdapter implements ChannelAdapter {
  readonly type = 'webchat' as const;

  private readonly handlers: Array<(message: IncomingMessage) => Promise<void>> = [];

  async connect(tenantId: string, config: unknown): Promise<void> {
    const parsed = readWebChatConfig(config);
    const stored: Prisma.InputJsonObject = {
      greeting: parsed.greeting,
      accentColor: parsed.accentColor,
    };
    const existing = await prisma.channel.findFirst({
      where: { tenantId, type: 'webchat' },
      orderBy: { id: 'asc' },
    });
    if (existing) {
      await prisma.channel.update({
        where: { id: existing.id },
        data: { status: 'connected', config: stored },
      });
      return;
    }
    await prisma.channel.create({
      data: {
        tenantId,
        type: 'webchat',
        status: 'connected',
        config: stored,
      },
    });
  }

  async disconnect(tenantId: string): Promise<void> {
    await prisma.channel.updateMany({
      where: { tenantId, type: 'webchat' },
      data: { status: 'disconnected' },
    });
  }

  /**
   * No hay una red externa a la que entregar el mensaje: el humano ya lo guardó
   * en `Message` y el widget lo lee en el próximo polling.
   */
  async sendMessage(
    _tenantId: string,
    _externalContactId: string,
    _content: string,
  ): Promise<void> {
    return;
  }

  async getStatus(tenantId: string): Promise<RuntimeStatus> {
    const channel = await prisma.channel.findFirst({
      where: { tenantId, type: 'webchat' },
      orderBy: { id: 'asc' },
      select: { status: true },
    });
    return channel?.status ?? 'disconnected';
  }

  onMessageReceived(handler: (message: IncomingMessage) => Promise<void>): void {
    this.handlers.push(handler);
  }
}

export const webChatAdapter = new WebChatAdapter();
