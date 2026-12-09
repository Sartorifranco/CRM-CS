import { Prisma } from '@prisma/client';
import type { IncomingMessage } from '../types';
import { prisma } from '../../db/prisma';
import { encryptSecret } from '../../lib/secrets';
import { handleIncomingMessage } from '../message-router';
import {
  TelegramApiError,
  messagesFromUpdates,
  readBotToken,
  readUpdateOffset,
  telegramGetUpdates,
} from './telegram-api';

export interface TelegramPollParams {
  tenantId: string;
  channelId: string;
  deliver?: (message: IncomingMessage) => Promise<void>;
}

/**
 * Un tick de polling. `getUpdates` con `timeout=0`: el intervalo del scheduler
 * ya pregunta cada pocos segundos, sin webhook ni long-polling largo.
 */
export async function pollTelegramChannel(params: TelegramPollParams): Promise<void> {
  const deliver = params.deliver ?? handleIncomingMessage;
  const channel = await prisma.channel.findFirst({
    where: {
      id: params.channelId,
      tenantId: params.tenantId,
      type: 'telegram',
      status: 'connected',
    },
  });
  if (!channel) {
    return;
  }

  const botToken = readBotToken(channel.config);
  const updateOffset = readUpdateOffset(channel.config);

  let body: unknown;
  try {
    body = await telegramGetUpdates(botToken, updateOffset);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'error desconocido';
    console.error('No se pudieron leer los mensajes de Telegram', message);
    if (error instanceof TelegramApiError && (error.status === 401 || error.status === 403)) {
      await prisma.channel.updateMany({
        where: {
          id: channel.id,
          tenantId: params.tenantId,
          type: 'telegram',
          status: 'connected',
        },
        data: { status: 'error' },
      });
    }
    return;
  }

  const parsed = messagesFromUpdates(body);
  for (const item of parsed.messages) {
    await deliver({
      tenantId: params.tenantId,
      channelId: channel.id,
      externalContactId: item.externalContactId,
      contactName: item.contactName,
      content: item.content,
      externalMessageId: item.externalMessageId,
      receivedAt: item.receivedAt,
    });
  }

  if (parsed.nextOffset === null || parsed.nextOffset === updateOffset) {
    return;
  }

  const stored: Prisma.InputJsonObject = {
    botToken: encryptSecret(botToken),
    updateOffset: parsed.nextOffset,
  };
  await prisma.channel.updateMany({
    where: {
      id: channel.id,
      tenantId: params.tenantId,
      type: 'telegram',
      status: 'connected',
    },
    data: { config: stored },
  });
}
