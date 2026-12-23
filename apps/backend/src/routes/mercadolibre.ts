import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { requireTenantAdmin } from '../lib/tenant-admin';
import { requireProduct } from '../platform/products';
import { readMlConfig, storeMlConfig, withTokens } from '../channels/mercadolibre/MercadoLibreAdapter';
import { MercadoLibreApiError, mlAuthorizationUrl, mlExchangeCode, mlGetMe } from '../channels/mercadolibre/ml-api';
import { isQueueUnavailable } from '../queues/telegram';
import { scheduleMercadoLibrePoll, unscheduleMercadoLibrePoll } from '../queues/mercadolibre';

const MAX_ACCOUNTS_PER_TENANT = 3;

interface AuthorizeBody {
  channelId?: string;
  name?: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

interface ConnectBody {
  /** Opcional si `code` es la dirección de vuelta completa: se busca por el state. */
  channelId?: string;
  /** El código, o la dirección entera a la que volvió el navegador después de autorizar. */
  code: string;
}

interface ChannelIdBody {
  channelId: string;
}

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2023') {
    void reply.code(400).send({ error: 'invalid_id' });
    return true;
  }
  if (isQueueUnavailable(error)) {
    void reply.code(503).send({ error: 'queue_unavailable' });
    return true;
  }
  return false;
}

/** Acepta el código suelto o la URL completa de vuelta (`...?code=TG-...&state=...`). */
export function parseAuthorizationInput(input: string): { code: string; state: string | null } {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      return { code: url.searchParams.get('code')?.trim() ?? '', state: url.searchParams.get('state') };
    } catch {
      return { code: '', state: null };
    }
  }
  const query = /[?&]code=([^&\s]+)/.exec(trimmed);
  if (query?.[1]) {
    const state = /[?&]state=([^&\s]+)/.exec(trimmed)?.[1] ?? null;
    return { code: decodeURIComponent(query[1]), state };
  }
  return { code: trimmed, state: null };
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

const uuid = { type: 'string', format: 'uuid' } as const;

export async function registerMercadoLibreRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

    app.get<{ Params: { id: string } }>(
      '/channels/mercadolibre/:id',
      { schema: { params: { type: 'object', required: ['id'], properties: { id: uuid } } } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }
        const channel = await prisma.channel.findFirst({
          where: { id: request.params.id, tenantId, type: 'mercadolibre' },
          select: { id: true, name: true, status: true, config: true },
        });
        if (!channel) {
          return reply.code(404).send({ error: 'channel_not_found' });
        }
        const config = readMlConfig(channel.config);
        return {
          id: channel.id,
          name: channel.name,
          status: channel.status,
          clientId: config.clientId,
          redirectUri: config.redirectUri,
          hasSecret: Boolean(config.clientSecret),
          nickname: config.nickname ?? null,
          sellerId: config.sellerId ?? null,
        };
      },
    );

    app.post<{ Body: AuthorizeBody }>(
      '/channels/mercadolibre/authorize',
      {
        preHandler: requireTenantAdmin,
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['clientId', 'redirectUri'],
            properties: {
              channelId: uuid,
              name: { type: 'string', maxLength: 60 },
              clientId: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[0-9A-Za-z_-]+$' },
              clientSecret: { type: 'string', minLength: 1, maxLength: 200 },
              redirectUri: { type: 'string', minLength: 1, maxLength: 500 },
            },
          },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }
        const redirectUri = request.body.redirectUri.trim();
        if (!isHttpsUrl(redirectUri)) {
          return reply.code(400).send({
            error: 'invalid_redirect_uri',
            message: 'La dirección de retorno tiene que empezar con https:// (Mercado Libre no acepta otra).',
          });
        }
        try {
          const existing = request.body.channelId
            ? await prisma.channel.findFirst({
                where: { id: request.body.channelId, tenantId, type: 'mercadolibre' },
              })
            : null;
          if (request.body.channelId && !existing) {
            return reply.code(404).send({ error: 'channel_not_found' });
          }
          if (!existing) {
            const count = await prisma.channel.count({ where: { tenantId, type: 'mercadolibre' } });
            if (count >= MAX_ACCOUNTS_PER_TENANT) {
              return reply.code(409).send({
                error: 'channel_limit',
                message: `Se pueden conectar hasta ${MAX_ACCOUNTS_PER_TENANT} cuentas de Mercado Libre.`,
              });
            }
          }
          const previous = existing ? readMlConfig(existing.config) : null;
          const clientId = request.body.clientId.trim();
          const clientSecret =
            request.body.clientSecret?.trim() || (previous && previous.clientId === clientId ? previous.clientSecret : '');
          if (!clientSecret) {
            return reply.code(400).send({
              error: 'missing_client_secret',
              message: 'Falta la clave secreta (Client Secret) de la app de Mercado Libre.',
            });
          }
          const state = randomBytes(16).toString('hex');
          const config = { ...(previous ?? {}), clientId, clientSecret, redirectUri, state };
          const name = request.body.name?.trim();
          const channel = existing
            ? await prisma.channel.update({
                where: { id: existing.id },
                data: { config: storeMlConfig(config), ...(name ? { name } : {}) },
                select: { id: true },
              })
            : await prisma.channel.create({
                data: {
                  tenantId,
                  type: 'mercadolibre',
                  name: name ?? '',
                  status: 'disconnected',
                  config: storeMlConfig(config),
                },
                select: { id: true },
              });
          return { channelId: channel.id, authUrl: mlAuthorizationUrl(clientId, redirectUri, state) };
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    app.post<{ Body: ConnectBody }>(
      '/channels/mercadolibre/connect',
      {
        preHandler: requireTenantAdmin,
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['code'],
            properties: { channelId: uuid, code: { type: 'string', minLength: 1, maxLength: 2000 } },
          },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }
        try {
          const { code, state } = parseAuthorizationInput(request.body.code);
          const channel = request.body.channelId
            ? await prisma.channel.findFirst({
                where: { id: request.body.channelId, tenantId, type: 'mercadolibre' },
              })
            : state
              ? await prisma.channel.findFirst({
                  where: { tenantId, type: 'mercadolibre', config: { path: ['state'], equals: state } },
                })
              : null;
          if (!channel) {
            return reply.code(404).send({
              error: 'channel_not_found',
              message: 'No encontré la autorización pendiente. Volvé a Configuración → Canales y tocá "Autorizar".',
            });
          }
          const config = readMlConfig(channel.config);
          if (!code) {
            return reply.code(400).send({
              error: 'invalid_code',
              message: 'No encontré el código. Pegá la dirección completa a la que te llevó Mercado Libre.',
            });
          }
          // Si vino la URL entera, el state tiene que ser el que se generó para esta cuenta.
          if (state && state !== config.state) {
            return reply.code(400).send({
              error: 'invalid_state',
              message: 'Ese código es de otra autorización. Tocá "Autorizar" de nuevo y usá el último.',
            });
          }

          let tokens;
          let me;
          try {
            tokens = await mlExchangeCode({
              clientId: config.clientId,
              clientSecret: config.clientSecret,
              code,
              redirectUri: config.redirectUri,
            });
            me = await mlGetMe(tokens.accessToken);
          } catch (error) {
            if (error instanceof MercadoLibreApiError) {
              return reply.code(400).send({
                error: 'mercadolibre_rejected',
                message:
                  error.code === 'invalid_grant'
                    ? 'Mercado Libre rechazó el código: vence a los pocos minutos y sirve una sola vez. Autorizá de nuevo.'
                    : `Mercado Libre rechazó la conexión: ${error.message}`,
              });
            }
            throw error;
          }

          const duplicate = await prisma.channel.findFirst({
            where: {
              tenantId,
              type: 'mercadolibre',
              id: { not: channel.id },
              config: { path: ['sellerId'], equals: me.id },
            },
            select: { id: true },
          });
          if (duplicate) {
            return reply.code(409).send({
              error: 'account_already_connected',
              message: 'Esa cuenta de Mercado Libre ya está conectada.',
            });
          }

          const next = { ...withTokens(config, tokens), sellerId: me.id, nickname: me.nickname, state: undefined };
          await prisma.channel.update({
            where: { id: channel.id },
            data: {
              status: 'connected',
              config: storeMlConfig(next),
              ...(channel.name ? {} : { name: me.nickname }),
            },
          });
          await scheduleMercadoLibrePoll({ tenantId, channelId: channel.id });
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'channel.connected',
            entityType: 'channel',
            entityId: channel.id,
            metadata: { type: 'mercadolibre' },
          });
          return { channelId: channel.id, status: 'connected', nickname: me.nickname };
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );

    app.post<{ Body: ChannelIdBody }>(
      '/channels/mercadolibre/disconnect',
      {
        preHandler: requireTenantAdmin,
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['channelId'],
            properties: { channelId: uuid },
          },
        },
      },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }
        try {
          const channel = await prisma.channel.findFirst({
            where: { id: request.body.channelId, tenantId, type: 'mercadolibre' },
          });
          if (!channel) {
            return reply.code(404).send({ error: 'channel_not_found' });
          }
          const config = readMlConfig(channel.config);
          // Se borran los permisos; quedan los datos de la app para volver a autorizar.
          await prisma.channel.update({
            where: { id: channel.id },
            data: {
              status: 'disconnected',
              config: storeMlConfig({
                clientId: config.clientId,
                clientSecret: config.clientSecret,
                redirectUri: config.redirectUri,
              }),
            },
          });
          await unscheduleMercadoLibrePoll(channel.id);
          await recordAudit({
            tenantId,
            actorUserId: request.user.userId,
            action: 'channel.disconnected',
            entityType: 'channel',
            entityId: channel.id,
            metadata: { type: 'mercadolibre' },
          });
          return { channelId: channel.id, status: 'disconnected' };
        } catch (error) {
          if (sendDataError(error, reply)) return;
          throw error;
        }
      },
    );
  });
}
