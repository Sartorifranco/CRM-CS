import { Prisma } from '@prisma/client';
import type { ChannelAdapter, IncomingMessage } from '../types';
import { prisma } from '../../db/prisma';
import { encryptSecret } from '../../lib/secrets';
import { scheduleTelegramPoll, unscheduleTelegramPoll } from '../../queues/telegram';
import {
  TelegramApiError,
  TelegramChannelError,
  readBotToken,
  readUpdateOffset,
  telegramGetMe,
  telegramSendMessage,
} from './telegram-api';

type RuntimeStatus = 'disconnected' | 'pending_qr' | 'connected' | 'error';

export { TelegramChannelError } from './telegram-api';

function assertChatId(value: string): string {
  const chatId = value.trim();
  if (!/^-?\d{1,20}$/.test(chatId)) {
    throw new Error('El chat de Telegram es inválido');
  }
  return chatId;
}

export class TelegramAdapter implements ChannelAdapter {
  readonly type = 'telegram' as const;

  private readonly handlers: Array<(message: IncomingMessage) => Promise<void>> = [];

  async connect(tenantId: string, config: unknown): Promise<void> {
    const botToken = readBotToken(config);
    const updateOffset = await this.offsetFor(tenantId, botToken);

    try {
      await telegramGetMe(botToken);
    } catch (error) {
      if (error instanceof TelegramChannelError) {
        await this.save(tenantId, botToken, updateOffset, 'error');
        await this.stopPollingQuietly(tenantId);
      }
      throw error;
    }

    const channel = await this.save(tenantId, botToken, updateOffset, 'connected');
    await scheduleTelegramPoll({ tenantId, channelId: channel.id });
  }

  async disconnect(tenantId: string): Promise<void> {
    await unscheduleTelegramPoll(tenantId);
    await prisma.channel.updateMany({
      where: { tenantId, type: 'telegram' },
      data: { status: 'disconnected' },
    });
  }

  async sendMessage(tenantId: string, externalContactId: string, content: string): Promise<void> {
    if (content.trim().length === 0) {
      throw new Error('El mensaje está vacío');
    }
    if (content.length > 4096) {
      throw new Error('Telegram acepta hasta 4096 caracteres');
    }
    const chatId = assertChatId(externalContactId);
    const channel = await prisma.channel.findFirst({
      where: { tenantId, type: 'telegram', status: 'connected' },
      orderBy: { id: 'asc' },
    });
    if (!channel) {
      throw new Error('El canal de Telegram no está conectado');
    }
    const botToken = readBotToken(channel.config);
    try {
      await telegramSendMessage(botToken, chatId, content);
    } catch (error) {
      if (error instanceof TelegramApiError) {
        throw new Error(error.message);
      }
      throw error;
    }
  }

  async getStatus(tenantId: string): Promise<RuntimeStatus> {
    const channel = await prisma.channel.findFirst({
      where: { tenantId, type: 'telegram' },
      orderBy: { id: 'asc' },
      select: { status: true },
    });
    return channel?.status ?? 'disconnected';
  }

  onMessageReceived(handler: (message: IncomingMessage) => Promise<void>): void {
    this.handlers.push(handler);
  }

  private async offsetFor(tenantId: string, botToken: string): Promise<number> {
    const existing = await prisma.channel.findFirst({
      where: { tenantId, type: 'telegram' },
      orderBy: { id: 'asc' },
      select: { config: true },
    });
    if (!existing) {
      return 0;
    }
    try {
      if (readBotToken(existing.config) !== botToken) {
        return 0;
      }
    } catch {
      return 0;
    }
    return readUpdateOffset(existing.config);
  }

  private async save(
    tenantId: string,
    botToken: string,
    updateOffset: number,
    status: 'connected' | 'error',
  ): Promise<{ id: string }> {
    const stored: Prisma.InputJsonObject = {
      botToken: encryptSecret(botToken),
      updateOffset,
    };
    const existing = await prisma.channel.findFirst({
      where: { tenantId, type: 'telegram' },
      orderBy: { id: 'asc' },
    });
    if (existing) {
      return prisma.channel.update({
        where: { id: existing.id },
        data: { status, config: stored },
        select: { id: true },
      });
    }
    return prisma.channel.create({
      data: {
        tenantId,
        type: 'telegram',
        status,
        config: stored,
      },
      select: { id: true },
    });
  }

  private async stopPollingQuietly(tenantId: string): Promise<void> {
    try {
      await unscheduleTelegramPoll(tenantId);
    } catch (error) {
      console.error(
        'No se pudo desprogramar el polling de Telegram',
        error instanceof Error ? error.message : error,
      );
    }
  }
}

export const telegramAdapter = new TelegramAdapter();
