import { Prisma, type DealStage } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { requireProduct } from '../platform/products';


const DEFAULT_DAYS = 7;
const MAX_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

const CHANNELS = ['whatsapp', 'email', 'webchat', 'telegram', 'mercadolibre'] as const;

type ChannelKey = (typeof CHANNELS)[number];

interface SummaryQuery {
  days?: number;
}

interface ChannelCounts {
  whatsapp: number;
  email: number;
  webchat: number;
  telegram: number;
  mercadolibre: number;
}

interface DayRow {
  date: string;
  channel: string;
  total: number;
}

interface AvgRow {
  avg_seconds: number | null;
}

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (
      error.code === 'P1000' ||
      error.code === 'P1001' ||
      error.code === 'P1003' ||
      error.code === 'P1017' ||
      error.code === 'P2021'
    ) {
      void reply.code(503).send({ error: 'database_unavailable' });
      return true;
    }
  }
  return false;
}

/** Argentina está en UTC-3 todo el año: el día del negocio empieza a las 03:00 UTC. */
const ARGENTINA_OFFSET_MS = 3 * 60 * 60 * 1000;

function dateKey(date: Date): string {
  return new Date(date.getTime() - ARGENTINA_OFFSET_MS).toISOString().slice(0, 10);
}

function startOfDay(date: Date): Date {
  return new Date(Date.parse(`${dateKey(date)}T00:00:00.000Z`) + ARGENTINA_OFFSET_MS);
}

function eachDay(start: Date, count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    dateKey(new Date(start.getTime() + index * DAY_MS)),
  );
}

/**
 * Conversaciones creadas en el período que atendió solo la IA: contestó, nunca pasó por una
 * persona y el cliente no quedó esperando (el último mensaje no es suyo).
 */
async function countHandledByAi(tenantId: string, from: Date, to: Date): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ total: number }>>`
    SELECT COUNT(*)::int AS total
    FROM "Conversation" c
    JOIN LATERAL (
      SELECT m.direction
      FROM "Message" m
      WHERE m."conversationId" = c.id
      ORDER BY m."createdAt" DESC, m.id DESC
      LIMIT 1
    ) last_message ON last_message.direction = 'out'::"MessageDirection"
    WHERE c."tenantId" = ${tenantId}::uuid
      AND c."createdAt" >= ${from}
      AND c."createdAt" < ${to}
      AND c."escalatedAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM "Message" m
        WHERE m."conversationId" = c.id AND m.sender = 'bot'::"MessageSender"
      )
      AND NOT EXISTS (
        SELECT 1 FROM "Message" m
        WHERE m."conversationId" = c.id AND m.sender = 'human'::"MessageSender"
      )
  `;
  return asNumber(rows[0]?.total);
}

/**
 * Cuánto tarda una persona en contestar desde que se derivó el chat. Mediana y no promedio: una
 * conversación olvidada un fin de semana no tapa cómo se atiende el resto.
 */
async function medianTeamResponseSeconds(
  tenantId: string,
  from: Date,
  to: Date,
): Promise<number | null> {
  const rows = await prisma.$queryRaw<Array<{ seconds: number | null }>>`
    SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (
      ORDER BY EXTRACT(EPOCH FROM (first_human.at - c."escalatedAt"))
    ) AS seconds
    FROM "Conversation" c
    JOIN LATERAL (
      SELECT MIN(m."createdAt") AS at
      FROM "Message" m
      WHERE m."conversationId" = c.id
        AND m.sender = 'human'::"MessageSender"
        AND m."createdAt" >= c."escalatedAt"
    ) first_human ON first_human.at IS NOT NULL
    WHERE c."tenantId" = ${tenantId}::uuid
      AND c."escalatedAt" >= ${from}
      AND c."escalatedAt" < ${to}
  `;
  const value = rows[0]?.seconds;
  return value === null || value === undefined ? null : Math.round(asNumber(value));
}

async function wonTotals(tenantId: string, from: Date, to: Date) {
  const result = await prisma.deal.aggregate({
    where: { tenantId, stage: 'won', closedAt: { gte: from, lt: to } },
    _sum: { value: true },
    _count: { _all: true },
  });
  return { count: result._count._all, value: Number(result._sum.value ?? 0) };
}

function emptyChannels(): ChannelCounts {
  return { whatsapp: 0, email: 0, webchat: 0, telegram: 0, mercadolibre: 0 };
}

function isChannel(value: string): value is ChannelKey {
  return (CHANNELS as readonly string[]).includes(value);
}

function asNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (value && typeof value === 'object') {
    const parsed = Number(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export async function registerMetricsRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.get<{ Querystring: SummaryQuery }>(
    '/metrics/summary',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            days: { type: 'integer', minimum: 1, maximum: MAX_DAYS },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const days = request.query.days ?? DEFAULT_DAYS;
      const now = new Date();
      const todayStart = startOfDay(now);
      const periodStart = new Date(todayStart.getTime() - (days - 1) * DAY_MS);
      // Mismo largo y misma hora del día: comparar hoy a las 11 con ayer completo siempre da peor.
      const previousStart = new Date(periodStart.getTime() - days * DAY_MS);
      const previousEnd = new Date(now.getTime() - days * DAY_MS);
      // `lt` con un margen: lo creado en este mismo milisegundo también cuenta.
      const periodEnd = new Date(now.getTime() + 1);
      const tomorrowStart = new Date(todayStart.getTime() + DAY_MS);
      const upcomingUntil = new Date(now.getTime() + 7 * DAY_MS);

      try {
        const closedStages: DealStage[] = ['won', 'lost'];
        const openDealWhere = {
          tenantId,
          stage: { notIn: closedStages },
        };
        const createdWhere = {
          tenantId,
          createdAt: { gte: periodStart, lte: now },
        };

        const [
          createdCount,
          resolvedByAi,
          escalated,
          avgRows,
          dayRows,
          openCount,
          openSum,
          won,
          previousNew,
          previousHandledByAi,
          previousWon,
          teamResponseSeconds,
          previousTeamResponseSeconds,
          waitingNow,
          dueToday,
          overdue,
          upcoming7Days,
        ] = await Promise.all([
          prisma.conversation.count({ where: createdWhere }),
          countHandledByAi(tenantId, periodStart, periodEnd),
          prisma.conversation.count({
            where: { tenantId, escalatedAt: { gte: periodStart, lte: now } },
          }),
          prisma.$queryRaw<AvgRow[]>`
            SELECT AVG(EXTRACT(EPOCH FROM (first_out.at - first_in.at))) AS avg_seconds
            FROM "Conversation" c
            JOIN LATERAL (
              SELECT MIN(m."createdAt") AS at
              FROM "Message" m
              WHERE m."conversationId" = c.id
                AND m.direction = 'in'::"MessageDirection"
            ) first_in ON first_in.at IS NOT NULL
            JOIN LATERAL (
              SELECT MIN(m."createdAt") AS at
              FROM "Message" m
              WHERE m."conversationId" = c.id
                AND m.direction = 'out'::"MessageDirection"
            ) first_out ON first_out.at IS NOT NULL AND first_out.at >= first_in.at
            WHERE c."tenantId" = ${tenantId}::uuid
              AND c."createdAt" >= ${periodStart}
              AND c."createdAt" <= ${now}
          `,
          prisma.$queryRaw<DayRow[]>`
            SELECT to_char(c."createdAt" - INTERVAL '3 hours', 'YYYY-MM-DD') AS date,
                   ch.type::text AS channel,
                   COUNT(*)::int AS total
            FROM "Conversation" c
            JOIN "Channel" ch ON ch.id = c."channelId"
            WHERE c."tenantId" = ${tenantId}::uuid
              AND c."createdAt" >= ${periodStart}
              AND c."createdAt" <= ${now}
            GROUP BY 1, 2
          `,
          prisma.deal.count({ where: openDealWhere }),
          prisma.deal.aggregate({ where: openDealWhere, _sum: { value: true } }),
          wonTotals(tenantId, periodStart, periodEnd),
          prisma.conversation.count({
            where: { tenantId, createdAt: { gte: previousStart, lt: previousEnd } },
          }),
          countHandledByAi(tenantId, previousStart, previousEnd),
          wonTotals(tenantId, previousStart, previousEnd),
          medianTeamResponseSeconds(tenantId, periodStart, periodEnd),
          medianTeamResponseSeconds(tenantId, previousStart, previousEnd),
          prisma.conversation.count({ where: { tenantId, status: 'needs_human' } }),
          prisma.followUpTask.count({
            where: {
              tenantId,
              status: 'pending',
              dueAt: { gte: todayStart, lt: tomorrowStart },
            },
          }),
          prisma.followUpTask.count({
            where: {
              tenantId,
              status: 'pending',
              dueAt: { lt: todayStart },
            },
          }),
          prisma.appointment.count({
            where: {
              tenantId,
              status: 'scheduled',
              scheduledAt: { gte: now, lt: upcomingUntil },
            },
          }),
        ]);

        const byChannelByDate = new Map<string, ChannelCounts>();
        for (const row of dayRows) {
          const date = String(row.date);
          const counts = byChannelByDate.get(date) ?? emptyChannels();
          if (isChannel(row.channel)) {
            counts[row.channel] += asNumber(row.total);
          }
          byChannelByDate.set(date, counts);
        }

        const byDay = eachDay(periodStart, days).map((date) => {
          const byChannel = byChannelByDate.get(date) ?? emptyChannels();
          const total = CHANNELS.reduce((sum, channel) => sum + byChannel[channel], 0);
          return { date, total, byChannel };
        });

        const avgRaw = avgRows[0]?.avg_seconds;
        const avgFirstResponseSeconds =
          avgRaw === null || avgRaw === undefined ? null : Math.round(asNumber(avgRaw));

        return {
          days,
          conversations: {
            new: createdCount,
            resolvedByAi,
            escalated,
            avgFirstResponseSeconds,
            teamResponseSeconds,
            waitingNow,
          },
          previous: {
            new: previousNew,
            resolvedByAi: previousHandledByAi,
            teamResponseSeconds: previousTeamResponseSeconds,
            wonValue: previousWon.value,
          },
          byDay,
          pipeline: {
            openCount,
            openValue: Number(openSum._sum?.value ?? 0),
            wonCount: won.count,
            wonValue: won.value,
          },
          tasks: { dueToday, overdue },
          appointments: { upcoming7Days },
        };
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );
  });
}
