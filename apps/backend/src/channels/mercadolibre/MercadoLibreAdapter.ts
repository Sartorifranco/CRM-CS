import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { decryptSecret, encryptSecret } from '../../lib/secrets';
import type { ChannelAdapter, IncomingMessage } from '../types';
import {
  ML_ANSWER_MAX_LENGTH,
  ML_POST_SALE_MAX_LENGTH,
  MercadoLibreApiError,
  mlAnswerQuestion,
  mlRefreshTokens,
  mlSendPackMessage,
  mlUnansweredQuestions,
  splitForLimit,
  type MlTokens,
} from './ml-api';

type RuntimeStatus = 'disconnected' | 'pending_qr' | 'connected' | 'error';

/** Se renueva el permiso cuando le queda menos que esto (dura 6 horas). */
const REFRESH_MARGIN_MS = 30 * 60 * 1000;

/**
 * Configuración guardada en Channel.config. Los secretos van cifrados con SECRETS_KEY.
 * `state` solo existe mientras se está autorizando.
 */
export interface MercadoLibreConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  state?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  sellerId?: string;
  nickname?: string;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function readMlConfig(raw: unknown): MercadoLibreConfig {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const secret = (value: unknown) => {
    const stored = str(value);
    return stored ? decryptSecret(stored) : undefined;
  };
  return {
    clientId: str(record.clientId) ?? '',
    clientSecret: secret(record.clientSecret) ?? '',
    redirectUri: str(record.redirectUri) ?? '',
    state: str(record.state),
    accessToken: secret(record.accessToken),
    refreshToken: secret(record.refreshToken),
    expiresAt: typeof record.expiresAt === 'number' ? record.expiresAt : undefined,
    sellerId: str(record.sellerId),
    nickname: str(record.nickname),
  };
}

export function storeMlConfig(config: MercadoLibreConfig): Prisma.InputJsonObject {
  const stored: Record<string, string | number> = {
    clientId: config.clientId,
    clientSecret: encryptSecret(config.clientSecret),
    redirectUri: config.redirectUri,
  };
  if (config.state) stored.state = config.state;
  if (config.accessToken) stored.accessToken = encryptSecret(config.accessToken);
  if (config.refreshToken) stored.refreshToken = encryptSecret(config.refreshToken);
  if (config.expiresAt) stored.expiresAt = config.expiresAt;
  if (config.sellerId) stored.sellerId = config.sellerId;
  if (config.nickname) stored.nickname = config.nickname;
  return stored;
}

export function withTokens(config: MercadoLibreConfig, tokens: MlTokens): MercadoLibreConfig {
  return {
    ...config,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    sellerId: tokens.userId || config.sellerId,
  };
}

export interface MlSession {
  token: string;
  sellerId: string;
  config: MercadoLibreConfig;
}

/**
 * Permiso vigente de la cuenta, renovándolo si está por vencer. El refresh token sirve una sola
 * vez: si dos procesos renuevan a la vez, el segundo recibe invalid_grant; en ese caso se relee
 * la base, donde el primero ya dejó el permiso nuevo.
 */
export async function mlSession(tenantId: string, channelId: string): Promise<MlSession> {
  const channel = await prisma.channel.findFirst({
    where: { id: channelId, tenantId, type: 'mercadolibre' },
    select: { config: true, status: true },
  });
  if (!channel || channel.status === 'disconnected') {
    throw new Error('La cuenta de Mercado Libre no está conectada');
  }
  const config = readMlConfig(channel.config);
  if (!config.accessToken || !config.refreshToken || !config.sellerId) {
    throw new Error('La cuenta de Mercado Libre no está autorizada');
  }
  if ((config.expiresAt ?? 0) - Date.now() > REFRESH_MARGIN_MS) {
    return { token: config.accessToken, sellerId: config.sellerId, config };
  }

  try {
    const tokens = await mlRefreshTokens({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      refreshToken: config.refreshToken,
    });
    const next = withTokens(config, tokens);
    // Solo se guarda si nadie lo renovó mientras tanto (compara el JSON leído).
    await prisma.channel.updateMany({
      where: { id: channelId, tenantId, config: { equals: channel.config as Prisma.InputJsonValue } },
      data: { config: storeMlConfig(next) },
    });
    return { token: tokens.accessToken, sellerId: next.sellerId ?? config.sellerId, config: next };
  } catch (error) {
    if (error instanceof MercadoLibreApiError && error.isAuthError) {
      const fresh = await prisma.channel.findFirst({
        where: { id: channelId, tenantId },
        select: { config: true },
      });
      const reread = readMlConfig(fresh?.config);
      if (reread.refreshToken && reread.refreshToken !== config.refreshToken && reread.accessToken) {
        return { token: reread.accessToken, sellerId: reread.sellerId ?? config.sellerId, config: reread };
      }
      await prisma.channel.updateMany({
        where: { id: channelId, tenantId },
        data: { status: 'error' },
      });
      throw new Error('Mercado Libre revocó el permiso: volvé a conectar la cuenta en Configuración → Canales');
    }
    throw error;
  }
}

/** El contacto de una compra es `pack:<packId>:<buyerId>`; el de una pregunta, el id del comprador. */
export function parseMlContact(externalId: string): { kind: 'pack'; packId: string; buyerId: string } | { kind: 'buyer'; buyerId: string } {
  const pack = /^pack:(\d+):(\d+)$/.exec(externalId);
  if (pack?.[1] && pack[2]) {
    return { kind: 'pack', packId: pack[1], buyerId: pack[2] };
  }
  if (/^\d+$/.test(externalId)) {
    return { kind: 'buyer', buyerId: externalId };
  }
  throw new Error('Contacto de Mercado Libre inválido');
}

export class MercadoLibreAdapter implements ChannelAdapter {
  readonly type = 'mercadolibre' as const;

  private readonly handlers: Array<(message: IncomingMessage) => Promise<void>> = [];

  /** La conexión real pasa por las rutas de OAuth (routes/mercadolibre.ts). */
  async connect(): Promise<void> {
    throw new Error('Mercado Libre se conecta autorizando la cuenta desde Configuración → Canales');
  }

  async disconnect(tenantId: string): Promise<void> {
    await prisma.channel.updateMany({
      where: { tenantId, type: 'mercadolibre' },
      data: { status: 'disconnected' },
    });
  }

  /** Por la primera cuenta conectada de la empresa. Para responder usar sendFromChannel. */
  async sendMessage(tenantId: string, externalContactId: string, content: string): Promise<void> {
    const channel = await prisma.channel.findFirst({
      where: { tenantId, type: 'mercadolibre', status: 'connected' },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    if (!channel) {
      throw new Error('La cuenta de Mercado Libre no está conectada');
    }
    await this.sendFromChannel(tenantId, channel.id, externalContactId, content);
  }

  /**
   * A un comprador que preguntó: responde todas sus preguntas pendientes con el mismo texto (la
   * respuesta se escribió viéndolas todas). A una compra: mensaje de postventa, partido en
   * mensajes de hasta 350 caracteres.
   */
  async sendFromChannel(
    tenantId: string,
    channelId: string,
    externalContactId: string,
    content: string,
  ): Promise<void> {
    const text = content.trim();
    if (!text) {
      throw new Error('El mensaje está vacío');
    }
    const contact = parseMlContact(externalContactId);
    const session = await mlSession(tenantId, channelId);
    try {
      if (contact.kind === 'pack') {
        for (const part of splitForLimit(text, ML_POST_SALE_MAX_LENGTH)) {
          await mlSendPackMessage(session.token, contact.packId, session.sellerId, contact.buyerId, part);
        }
        return;
      }
      if (text.length > ML_ANSWER_MAX_LENGTH) {
        throw new Error(`Mercado Libre acepta respuestas de hasta ${ML_ANSWER_MAX_LENGTH} caracteres`);
      }
      const pending = await mlUnansweredQuestions(session.token, session.sellerId, contact.buyerId);
      if (pending.length === 0) {
        throw new Error(
          'Este comprador no tiene preguntas sin responder: Mercado Libre solo deja escribirle respondiendo una pregunta o por una compra',
        );
      }
      for (const question of pending) {
        await mlAnswerQuestion(session.token, question.id, text);
      }
    } catch (error) {
      if (error instanceof MercadoLibreApiError) {
        throw new Error(`Mercado Libre: ${error.message}`);
      }
      throw error;
    }
  }

  async getStatus(tenantId: string): Promise<RuntimeStatus> {
    const channels = await prisma.channel.findMany({
      where: { tenantId, type: 'mercadolibre' },
      orderBy: { id: 'asc' },
      select: { status: true },
    });
    if (channels.some((channel) => channel.status === 'connected')) {
      return 'connected';
    }
    return channels[0]?.status ?? 'disconnected';
  }

  onMessageReceived(handler: (message: IncomingMessage) => Promise<void>): void {
    this.handlers.push(handler);
  }
}

export const mercadoLibreAdapter = new MercadoLibreAdapter();
