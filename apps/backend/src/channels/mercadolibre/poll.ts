import type { IncomingMessage } from '../types';
import { prisma } from '../../db/prisma';
import { handleIncomingMessage } from '../message-router';
import { mlSession } from './MercadoLibreAdapter';
import {
  mlGetItem,
  mlGetUserNickname,
  mlPackMessages,
  mlUnansweredQuestions,
  mlUnreadPacks,
  type MlItemSummary,
} from './ml-api';

export interface MercadoLibrePollParams {
  tenantId: string;
  channelId: string;
  deliver?: (message: IncomingMessage) => Promise<void>;
}

function money(value: number, currency: string): string {
  const formatted = value.toLocaleString('es-AR', { maximumFractionDigits: 2 });
  return currency === 'ARS' ? `$ ${formatted}` : `${currency} ${formatted}`;
}

/** Primera línea del mensaje: qué publicación es, con precio y stock para que la IA no invente. */
export function itemLine(item: MlItemSummary | null, itemId: string): string {
  if (!item) {
    return itemId ? `Pregunta en la publicación ${itemId}` : 'Pregunta en una publicación';
  }
  const details: string[] = [];
  if (item.price !== null) {
    details.push(money(item.price, item.currency));
  }
  if (item.available !== null) {
    details.push(item.available > 0 ? `${item.available} disponibles` : 'sin stock');
  }
  return `Pregunta en «${item.title}»${details.length ? ` (${details.join(' · ')})` : ''}`;
}

/**
 * Un ciclo: preguntas sin responder y mensajes nuevos de compras. Los repetidos los descarta el
 * router por el id externo, así que volver a leer una pregunta pendiente no la duplica.
 */
export async function pollMercadoLibreChannel(params: MercadoLibrePollParams): Promise<void> {
  const deliver = params.deliver ?? handleIncomingMessage;
  const channel = await prisma.channel.findFirst({
    where: { id: params.channelId, tenantId: params.tenantId, type: 'mercadolibre', status: 'connected' },
    select: { id: true },
  });
  if (!channel) {
    return;
  }
  const session = await mlSession(params.tenantId, channel.id);
  const nicknames = new Map<string, string | null>();
  const nickname = async (userId: string) => {
    if (!nicknames.has(userId)) {
      nicknames.set(userId, await mlGetUserNickname(session.token, userId));
    }
    return nicknames.get(userId) ?? undefined;
  };

  const known = async (externalIds: string[]) => {
    const rows = await prisma.message.findMany({
      where: { tenantId: params.tenantId, externalId: { in: externalIds } },
      select: { externalId: true },
    });
    return new Set(rows.map((row) => row.externalId));
  };

  const questions = await mlUnansweredQuestions(session.token, session.sellerId);
  const seen = await known(questions.map((question) => `mlq:${question.id}`));
  const items = new Map<string, MlItemSummary | null>();
  for (const question of questions) {
    if (seen.has(`mlq:${question.id}`) || !question.fromId) {
      continue;
    }
    if (!items.has(question.itemId)) {
      items.set(question.itemId, await mlGetItem(session.token, question.itemId));
    }
    await deliver({
      tenantId: params.tenantId,
      channelId: channel.id,
      externalContactId: question.fromId,
      contactName: await nickname(question.fromId),
      content: `${itemLine(items.get(question.itemId) ?? null, question.itemId)}\n${question.text}`,
      externalMessageId: `mlq:${question.id}`,
      receivedAt: question.createdAt,
    });
  }

  for (const packId of await mlUnreadPacks(session.token)) {
    const messages = await mlPackMessages(session.token, packId, session.sellerId);
    // Solo lo que escribió el comprador: lo del vendedor ya está guardado o lo mandó otra persona.
    const fromBuyer = messages.filter((message) => message.fromId && message.fromId !== session.sellerId);
    const already = await known(fromBuyer.map((message) => `mlm:${message.id}`));
    for (const message of fromBuyer.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
      if (already.has(`mlm:${message.id}`)) {
        continue;
      }
      const buyer = await nickname(message.fromId);
      await deliver({
        tenantId: params.tenantId,
        channelId: channel.id,
        externalContactId: `pack:${packId}:${message.fromId}`,
        contactName: `${buyer ?? 'Comprador'} · compra ${packId}`,
        content: message.text,
        externalMessageId: `mlm:${message.id}`,
        receivedAt: message.createdAt,
      });
    }
  }
}
