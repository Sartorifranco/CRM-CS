import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';

const NOTIFICATIONS_LIMIT = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export type NotificationType =
  | 'escalated'
  | 'assigned'
  | 'task_due'
  | 'appointment'
  | 'pending_ai'
  | 'quote_accepted';

export interface NotificationItem {
  id: string;
  type: NotificationType;
  title: string;
  detail: string;
  at: string;
  link: string;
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

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function endOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
}

function contactLabel(contact: {
  name: string;
  externalId: string | null;
  channel: { type: string } | null;
}): string {
  const name = contact.name.trim();
  if (name) {
    return name;
  }
  if (contact.channel?.type === 'webchat') {
    return 'Visitante del chat web';
  }
  return contact.externalId ?? 'Contacto';
}

const contactWithChannel = {
  select: {
    name: true,
    externalId: true,
    channel: { select: { type: true } },
  },
} as const;

export async function registerNotificationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/notifications', async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    const userId = request.user.userId;
    const now = new Date();
    const todayStart = startOfLocalDay(now);
    const todayEnd = endOfLocalDay(now);
    const nextDay = new Date(now.getTime() + DAY_MS);

    try {
      const [escalated, assigned, tasks, appointments, pendingReplies, acceptedQuotes] = await Promise.all([
        prisma.conversation.findMany({
          where: {
            tenantId,
            status: 'needs_human',
          },
          orderBy: [{ escalatedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
          take: NOTIFICATIONS_LIMIT,
          select: {
            id: true,
            escalatedAt: true,
            lastMessageAt: true,
            createdAt: true,
            escalationReason: true,
            contact: contactWithChannel,
          },
        }),
        prisma.conversation.findMany({
          where: {
            tenantId,
            assignedUserId: userId,
            status: { in: ['human', 'needs_human'] },
          },
          orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
          take: NOTIFICATIONS_LIMIT,
          select: {
            id: true,
            lastMessageAt: true,
            createdAt: true,
            contact: contactWithChannel,
          },
        }),
        prisma.followUpTask.findMany({
          where: {
            tenantId,
            assignedUserId: userId,
            status: 'pending',
            dueAt: { lte: todayEnd },
          },
          orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
          take: NOTIFICATIONS_LIMIT,
          select: {
            id: true,
            title: true,
            dueAt: true,
            conversationId: true,
            dealId: true,
          },
        }),
        prisma.appointment.findMany({
          where: {
            tenantId,
            status: 'scheduled',
            scheduledAt: { gte: now, lte: nextDay },
          },
          orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
          take: NOTIFICATIONS_LIMIT,
          select: {
            id: true,
            title: true,
            scheduledAt: true,
            contact: contactWithChannel,
          },
        }),
        prisma.pendingAiReply.findMany({
          where: { tenantId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: NOTIFICATIONS_LIMIT,
          select: {
            id: true,
            createdAt: true,
            conversationId: true,
            conversation: {
              select: {
                contact: contactWithChannel,
              },
            },
          },
        }),
        // Presupuestos que el cliente aceptó desde el link en la última semana.
        prisma.quote.findMany({
          where: {
            tenantId,
            status: 'accepted',
            respondedBy: 'cliente',
            respondedAt: { gte: new Date(Date.now() - 7 * DAY_MS) },
          },
          orderBy: { respondedAt: 'desc' },
          take: NOTIFICATIONS_LIMIT,
          select: {
            id: true,
            number: true,
            total: true,
            respondedAt: true,
            dealId: true,
            deal: { select: { contact: contactWithChannel } },
          },
        }),
      ]);

      const items: NotificationItem[] = [];

      for (const row of escalated) {
        items.push({
          id: `escalated:${row.id}`,
          type: 'escalated',
          title: `Derivada a humano · ${contactLabel(row.contact)}`,
          detail: row.escalationReason?.trim() || 'La IA pidió intervención',
          at: (row.escalatedAt ?? row.lastMessageAt ?? row.createdAt).toISOString(),
          link: `/bandeja?conversation=${row.id}`,
        });
      }

      for (const row of assigned) {
        items.push({
          id: `assigned:${row.id}`,
          type: 'assigned',
          title: `Asignada a vos · ${contactLabel(row.contact)}`,
          detail: 'Conversación a tu cargo',
          at: (row.lastMessageAt ?? row.createdAt).toISOString(),
          link: `/bandeja?conversation=${row.id}`,
        });
      }

      for (const row of acceptedQuotes) {
        items.push({
          id: `quote:${row.id}`,
          type: 'quote_accepted',
          title: `Presupuesto aceptado · ${contactLabel(row.deal.contact)}`,
          detail: `El cliente aceptó el N.º ${row.number} desde el link`,
          at: (row.respondedAt ?? new Date()).toISOString(),
          link: `/presupuestos?quote=${row.id}`,
        });
      }

      for (const row of tasks) {
        const overdue = row.dueAt.getTime() < todayStart.getTime();
        let link = '/tareas';
        if (row.dealId) {
          link = `/pipeline?deal=${row.dealId}`;
        } else if (row.conversationId) {
          link = `/bandeja?conversation=${row.conversationId}`;
        }
        items.push({
          id: `task:${row.id}`,
          type: 'task_due',
          title: overdue ? `Tarea vencida · ${row.title}` : `Tarea para hoy · ${row.title}`,
          detail: overdue ? 'Venció y sigue pendiente' : 'Vence hoy',
          at: row.dueAt.toISOString(),
          link,
        });
      }

      for (const row of appointments) {
        items.push({
          id: `appointment:${row.id}`,
          type: 'appointment',
          title: `Turno · ${row.title}`,
          detail: `Con ${contactLabel(row.contact)} en las próximas 24 h`,
          at: row.scheduledAt.toISOString(),
          link: '/turnos',
        });
      }

      for (const row of pendingReplies) {
        items.push({
          id: `pending_ai:${row.id}`,
          type: 'pending_ai',
          title: `Respuesta de IA pendiente · ${contactLabel(row.conversation.contact)}`,
          detail: 'Esperando tu aprobación',
          at: row.createdAt.toISOString(),
          link: `/bandeja?conversation=${row.conversationId}`,
        });
      }

      items.sort((a, b) => {
        const byDate = new Date(b.at).getTime() - new Date(a.at).getTime();
        if (byDate !== 0) {
          return byDate;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

      return items.slice(0, NOTIFICATIONS_LIMIT);
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });
}
