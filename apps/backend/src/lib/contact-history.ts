import type { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { displayStatus, readQuoteItems } from './quotes';

type Tx = Prisma.TransactionClient;

/**
 * Una persona puede tener varios contactos: uno por cada número de WhatsApp o canal por el que
 * escribe. Se agrupan con `primaryContactId` (el secundario apunta al principal) sin mover
 * conversaciones, porque cada una responde por su canal.
 */
export async function personRootId(tenantId: string, contactId: string, tx: Tx = prisma): Promise<string | null> {
  const contact = await tx.contact.findFirst({
    where: { id: contactId, tenantId },
    select: { id: true, primaryContactId: true },
  });
  if (!contact) return null;
  return contact.primaryContactId ?? contact.id;
}

export async function personContactIds(tenantId: string, rootId: string, tx: Tx = prisma): Promise<string[]> {
  const linked = await tx.contact.findMany({
    where: { tenantId, primaryContactId: rootId },
    select: { id: true },
  });
  return [rootId, ...linked.map((row) => row.id)];
}

/**
 * Contacto nuevo de un canal con el mismo teléfono o email que otra persona ya conocida: se
 * agrupa solo. Si coincide con más de una persona, no se adivina.
 */
export async function autoLinkNewContact(
  tx: Tx,
  contact: { id: string; tenantId: string; phone: string | null; email: string | null },
): Promise<string | null> {
  const or: Prisma.ContactWhereInput[] = [];
  if (contact.phone) or.push({ phone: contact.phone });
  if (contact.email) or.push({ email: contact.email });
  if (or.length === 0) return null;
  const matches = await tx.contact.findMany({
    where: { tenantId: contact.tenantId, id: { not: contact.id }, OR: or },
    select: { id: true, primaryContactId: true },
    take: 20,
  });
  const roots = new Set(matches.map((row) => row.primaryContactId ?? row.id));
  if (roots.size !== 1) return null;
  const [root] = [...roots];
  await tx.contact.update({ where: { id: contact.id }, data: { primaryContactId: root } });
  return root ?? null;
}

export type HistoryItem =
  | {
      type: 'conversation';
      at: Date;
      id: string;
      channelType: string;
      channelName: string;
      status: string;
      /** Lo primero que escribió el cliente en esa conversación. */
      firstMessage: string | null;
      messageCount: number;
    }
  | { type: 'quote'; at: Date; id: string; number: number; total: number; status: string; itemsSummary: string }
  | { type: 'won' | 'lost'; at: Date; id: string; title: string; value: number }
  | { type: 'appointment'; at: Date; id: string; title: string; status: string }
  | { type: 'order'; at: Date; id: string; number: number; total: number; status: string };

export interface ContactHistory {
  summary: {
    firstContactAt: Date | null;
    lastContactAt: Date | null;
    conversations: number;
    purchases: { count: number; total: number };
    openQuotes: { count: number; total: number };
    channels: Array<{ type: string; name: string }>;
  };
  items: HistoryItem[];
}

const MAX_ITEMS = 80;
const SNIPPET = 160;

function snippet(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > SNIPPET ? `${clean.slice(0, SNIPPET - 1)}…` : clean;
}

/** Todo lo que pasó con esta persona, por cualquier canal, lo más nuevo primero. */
export async function buildContactHistory(tenantId: string, rootId: string, ecommerce: boolean): Promise<ContactHistory> {
  const ids = await personContactIds(tenantId, rootId);
  const now = new Date();
  const [conversations, quotes, deals, appointments, orders] = await Promise.all([
    prisma.conversation.findMany({
      where: { tenantId, contactId: { in: ids } },
      orderBy: { createdAt: 'desc' },
      take: MAX_ITEMS,
      select: {
        id: true,
        status: true,
        createdAt: true,
        lastMessageAt: true,
        channel: { select: { type: true, name: true } },
        _count: { select: { messages: true } },
        messages: {
          where: { sender: 'contact' },
          orderBy: { createdAt: 'asc' },
          take: 1,
          select: { content: true },
        },
      },
    }),
    prisma.quote.findMany({
      where: { tenantId, deal: { contactId: { in: ids } } },
      orderBy: { number: 'desc' },
      take: MAX_ITEMS,
      select: { id: true, number: true, total: true, status: true, validUntil: true, sentAt: true, createdAt: true, items: true },
    }),
    prisma.deal.findMany({
      where: { tenantId, contactId: { in: ids }, stage: { in: ['won', 'lost'] } },
      orderBy: { updatedAt: 'desc' },
      take: MAX_ITEMS,
      select: { id: true, title: true, stage: true, value: true, closedAt: true, updatedAt: true },
    }),
    prisma.appointment.findMany({
      where: { tenantId, contactId: { in: ids } },
      orderBy: { scheduledAt: 'desc' },
      take: 40,
      select: { id: true, title: true, status: true, scheduledAt: true },
    }),
    ecommerce
      ? prisma.order.findMany({
          where: { tenantId, contactId: { in: ids } },
          orderBy: { createdAt: 'desc' },
          take: 40,
          select: { id: true, number: true, status: true, total: true, createdAt: true },
        })
      : Promise.resolve([]),
  ]);

  const items: HistoryItem[] = [];
  for (const row of conversations) {
    items.push({
      type: 'conversation',
      at: row.createdAt,
      id: row.id,
      channelType: row.channel.type,
      channelName: row.channel.name,
      status: row.status,
      firstMessage: row.messages[0] ? snippet(row.messages[0].content) : null,
      messageCount: row._count.messages,
    });
  }
  let openQuotes = 0;
  let openTotal = 0;
  for (const row of quotes) {
    const status = displayStatus(row.status, row.validUntil, now);
    const total = Number(row.total);
    if (status === 'sent') {
      openQuotes += 1;
      openTotal += total;
    }
    const lines = readQuoteItems(row.items).map((item) => item.description);
    items.push({
      type: 'quote',
      at: row.sentAt ?? row.createdAt,
      id: row.id,
      number: row.number,
      total,
      status,
      itemsSummary: snippet(lines.slice(0, 4).join(', ') + (lines.length > 4 ? ` y ${lines.length - 4} más` : '')),
    });
  }
  let purchases = 0;
  let purchasedTotal = 0;
  for (const row of deals) {
    const value = Number(row.value);
    if (row.stage === 'won') {
      purchases += 1;
      purchasedTotal += value;
    }
    items.push({
      type: row.stage === 'won' ? 'won' : 'lost',
      at: row.closedAt ?? row.updatedAt,
      id: row.id,
      title: row.title,
      value,
    });
  }
  for (const row of appointments) {
    items.push({ type: 'appointment', at: row.scheduledAt, id: row.id, title: row.title, status: row.status });
  }
  for (const row of orders) {
    items.push({ type: 'order', at: row.createdAt, id: row.id, number: row.number, total: Number(row.total), status: row.status });
  }
  items.sort((a, b) => b.at.getTime() - a.at.getTime());

  const contactTimes = conversations.flatMap((row) => [row.createdAt, row.lastMessageAt ?? row.createdAt]);
  const channels = new Map<string, { type: string; name: string }>();
  for (const row of conversations) {
    channels.set(`${row.channel.type}:${row.channel.name}`, { type: row.channel.type, name: row.channel.name });
  }
  return {
    summary: {
      firstContactAt: contactTimes.length ? new Date(Math.min(...contactTimes.map((date) => date.getTime()))) : null,
      lastContactAt: contactTimes.length ? new Date(Math.max(...contactTimes.map((date) => date.getTime()))) : null,
      conversations: conversations.length,
      purchases: { count: purchases, total: purchasedTotal },
      openQuotes: { count: openQuotes, total: openTotal },
      channels: [...channels.values()],
    },
    items: items.slice(0, MAX_ITEMS),
  };
}

function pesos(cents: number): string {
  return `$ ${(cents / 100).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
}

function day(date: Date): string {
  return date.toLocaleDateString('es-AR', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'America/Argentina/Cordoba' });
}

/**
 * Lo que la IA necesita saber de este cliente para no preguntarle de nuevo: compras y
 * presupuestos. Corto a propósito (cada línea cuesta en cada respuesta).
 */
export async function customerHistoryForAi(tenantId: string, contactId: string): Promise<string | null> {
  const root = await personRootId(tenantId, contactId);
  if (!root) return null;
  const ids = await personContactIds(tenantId, root);
  const [quotes, won] = await Promise.all([
    prisma.quote.findMany({
      where: { tenantId, status: { not: 'draft' }, deal: { contactId: { in: ids } } },
      orderBy: { number: 'desc' },
      take: 3,
      select: { number: true, total: true, status: true, validUntil: true, sentAt: true, items: true },
    }),
    prisma.deal.findMany({
      where: { tenantId, contactId: { in: ids }, stage: 'won' },
      orderBy: { closedAt: 'desc' },
      take: 3,
      select: { title: true, value: true, closedAt: true },
    }),
  ]);
  if (quotes.length === 0 && won.length === 0) return null;
  const labels: Record<string, string> = { sent: 'enviado, sin respuesta', expired: 'vencido', accepted: 'aceptado', rejected: 'rechazado' };
  const lines = ['Historial de este cliente (para responder sobre sus compras y presupuestos; no lo recites entero):'];
  for (const quote of quotes) {
    const items = readQuoteItems(quote.items).map((item) => item.description).slice(0, 3).join(', ');
    const status = labels[displayStatus(quote.status, quote.validUntil)] ?? quote.status;
    lines.push(
      `- Presupuesto N.º ${quote.number}${quote.sentAt ? ` del ${day(quote.sentAt)}` : ''}: ${pesos(Number(quote.total))}, ${status}${items ? ` (${items})` : ''}.`,
    );
  }
  for (const deal of won) {
    lines.push(`- Compró: ${deal.title}${deal.closedAt ? ` el ${day(deal.closedAt)}` : ''}, ${pesos(Number(deal.value))}.`);
  }
  return lines.join('\n');
}
