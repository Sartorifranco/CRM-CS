import { UnrecoverableError, type Job } from 'bullmq';
import type { Order, Prisma, Store } from '@prisma/client';
import { sendTenantEmail } from '../../channels/email/send-tenant-email';
import { normalizeWhatsAppNumber } from '../../channels/whatsapp/phone';
import { whatsAppAdapter } from '../../channels/whatsapp/WhatsAppAdapter';
import { prisma } from '../../db/prisma';
import {
  isSystemMailConfigured,
  publicAppUrl,
  sendSystemMail,
  type SystemMail,
} from '../../lib/system-mailer';
import {
  enqueueStoreNotifyJob,
  type StoreNotifyChannel,
  type StoreNotifyEvent,
  type StoreNotifyJobData,
} from '../../queues/store-notify';

export type OrderNotifyEvent = StoreNotifyEvent;

const NOTIFY_EVENTS: ReadonlySet<string> = new Set([
  'paid',
  'shipped',
  'ready_for_pickup',
  'delivered',
  'cancelled',
]);

export function isOrderNotifyEvent(value: string): value is OrderNotifyEvent {
  return NOTIFY_EVENTS.has(value);
}

function money(value: Prisma.Decimal | number): number {
  return typeof value === 'number' ? value : Number(value);
}

function truncateMessage(message: string, max = 500): string {
  const clean = message.replace(/[\r\n]+/g, ' ').trim();
  return (clean || 'Error desconocido').slice(0, max);
}

function orderStatusUrl(store: Pick<Store, 'slug'>, order: Pick<Order, 'publicToken'>): string {
  return `${publicAppUrl()}/t/${store.slug}/pedido/${order.publicToken}`;
}

function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('es-AR', { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount} ${currency}`;
  }
}

export type BuildNotificationOrder = Pick<
  Order,
  | 'number'
  | 'publicToken'
  | 'total'
  | 'currency'
  | 'shippingMethod'
  | 'trackingCode'
  | 'trackingUrl'
  | 'cancelReason'
  | 'paidAt'
  | 'status'
>;

export type BuildNotificationStore = Pick<Store, 'name' | 'slug' | 'pickupAddress'>;

/** Función pura: armá el asunto y el cuerpo del aviso al comprador. */
export function buildOrderNotification(
  order: BuildNotificationOrder,
  store: BuildNotificationStore,
  event: OrderNotifyEvent,
): { subject: string; text: string } {
  const link = orderStatusUrl(store, order);
  const pedido = `Pedido #${order.number}`;
  const storeName = store.name.trim() || 'la tienda';

  switch (event) {
    case 'paid': {
      const method =
        order.shippingMethod === 'pickup' ? 'retiro en el local' : 'envío a domicilio';
      const total = formatMoney(money(order.total), order.currency);
      return {
        subject: `${storeName}: recibimos el pago de tu ${pedido}`,
        text: [
          `Hola, te escribe ${storeName}.`,
          `Recibimos el pago de tu ${pedido} por ${total}.`,
          `Método de entrega: ${method}.`,
          `Vas a poder seguir el estado acá: ${link}`,
        ].join('\n'),
      };
    }
    case 'shipped': {
      const trackingLines: string[] = [];
      if (order.trackingCode?.trim()) {
        trackingLines.push(`Código de seguimiento: ${order.trackingCode.trim()}`);
      }
      if (order.trackingUrl?.trim()) {
        trackingLines.push(`Seguí el envío acá: ${order.trackingUrl.trim()}`);
      }
      return {
        subject: `${storeName}: tu ${pedido} ya salió`,
        text: [
          `Hola, te escribe ${storeName}.`,
          `Tu ${pedido} ya está en camino.`,
          ...trackingLines,
          `Más detalles: ${link}`,
        ].join('\n'),
      };
    }
    case 'ready_for_pickup': {
      const address = store.pickupAddress?.trim() || 'el local';
      return {
        subject: `${storeName}: tu ${pedido} está listo para retirar`,
        text: [
          `Hola, te escribe ${storeName}.`,
          `Tu ${pedido} ya está listo para retirar en ${address}.`,
          `Más detalles: ${link}`,
        ].join('\n'),
      };
    }
    case 'delivered': {
      return {
        subject: `${storeName}: tu ${pedido} fue entregado`,
        text: [
          `Hola, te escribe ${storeName}.`,
          `Marcamos tu ${pedido} como entregado.`,
          `Si necesitás algo, escribinos. Detalle del pedido: ${link}`,
        ].join('\n'),
      };
    }
    case 'cancelled': {
      const reason = order.cancelReason?.trim();
      const lines = [
        `Hola, te escribe ${storeName}.`,
        `Tu ${pedido} fue cancelado.`,
      ];
      if (reason) {
        lines.push(`Motivo: ${reason}`);
      }
      if (order.paidAt || order.status === 'paid') {
        lines.push(
          'Como el pedido estaba pago, el comercio se va a contactar con vos por el reintegro.',
        );
      }
      lines.push(`Detalle: ${link}`);
      return {
        subject: `${storeName}: tu ${pedido} fue cancelado`,
        text: lines.join('\n'),
      };
    }
  }
}

async function recordNotifyEvent(params: {
  tenantId: string;
  orderId: string;
  type: 'notification_sent' | 'notification_failed';
  notifyEvent: string;
  channel: StoreNotifyChannel;
  message?: string | null;
}): Promise<void> {
  await prisma.orderEvent.create({
    data: {
      tenantId: params.tenantId,
      orderId: params.orderId,
      type: params.type,
      notifyEvent: params.notifyEvent,
      channel: params.channel,
      message: params.message ? truncateMessage(params.message) : null,
    },
  });
}

/**
 * Encola avisos al comprador según los canales habilitados en la tienda.
 * Nunca lanza: si Redis falla, loguea y reporta los canales fallidos en `failed`.
 */
export async function enqueueOrderNotificationDetailed(
  orderId: string,
  event: OrderNotifyEvent,
  options: { resend?: boolean } = {},
): Promise<{ queued: StoreNotifyChannel[]; failed: StoreNotifyChannel[] }> {
  const queued: StoreNotifyChannel[] = [];
  const failed: StoreNotifyChannel[] = [];
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        tenantId: true,
        store: { select: { notifyEmail: true, notifyWhatsApp: true } },
      },
    });
    if (!order?.store) return { queued, failed };

    const channels: StoreNotifyChannel[] = [];
    if (order.store.notifyEmail) channels.push('email');
    if (order.store.notifyWhatsApp) channels.push('whatsapp');

    for (const channel of channels) {
      try {
        await enqueueStoreNotifyJob(
          {
            orderId: order.id,
            tenantId: order.tenantId,
            event,
            channel,
          },
          { resend: options.resend },
        );
        queued.push(channel);
      } catch (error) {
        failed.push(channel);
        console.error(
          `No se pudo encolar aviso ${event}/${channel} del pedido ${orderId}`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  } catch (error) {
    console.error(
      `enqueueOrderNotification falló para ${orderId}/${event}`,
      error instanceof Error ? error.message : error,
    );
  }
  return { queued, failed };
}

export async function enqueueOrderNotification(
  orderId: string,
  event: OrderNotifyEvent,
  options: { resend?: boolean } = {},
): Promise<StoreNotifyChannel[]> {
  return (await enqueueOrderNotificationDetailed(orderId, event, options)).queued;
}

export interface StoreNotifyDependencies {
  sendEmailViaChannel?: (
    tenantId: string,
    to: string,
    text: string,
    subject: string,
  ) => Promise<void>;
  sendSystemMail?: (mail: SystemMail) => Promise<void>;
  isSystemMailConfigured?: () => boolean;
  sendWhatsApp?: (tenantId: string, to: string, text: string) => Promise<void>;
  getWhatsAppStatus?: (tenantId: string) => Promise<string>;
  hasEmailChannel?: (tenantId: string) => Promise<boolean>;
  hasWhatsAppChannel?: (tenantId: string) => Promise<boolean>;
}

async function defaultHasEmailChannel(tenantId: string): Promise<boolean> {
  const channel = await prisma.channel.findFirst({
    where: { tenantId, type: 'email', status: 'connected' },
    select: { id: true },
  });
  return channel !== null;
}

async function defaultHasWhatsAppChannel(tenantId: string): Promise<boolean> {
  const channel = await prisma.channel.findFirst({
    where: { tenantId, type: 'whatsapp' },
    select: { id: true },
  });
  return channel !== null;
}

export async function processStoreNotifyJob(
  job: Pick<Job<StoreNotifyJobData>, 'data' | 'attemptsMade' | 'opts'>,
  deps: StoreNotifyDependencies = {},
): Promise<void> {
  const { orderId, tenantId, event, channel } = job.data;
  if (!orderId || !tenantId || !event || !channel) {
    throw new UnrecoverableError('Job de store-notify incompleto');
  }

  const order = await prisma.order.findFirst({
    where: { id: orderId, tenantId },
    include: {
      store: {
        select: {
          name: true,
          slug: true,
          pickupAddress: true,
          notifyEmail: true,
          notifyWhatsApp: true,
        },
      },
    },
  });
  if (!order) {
    throw new UnrecoverableError(`Pedido no encontrado: ${orderId}`);
  }

  const { subject, text } = buildOrderNotification(order, order.store, event);
  const link = orderStatusUrl(order.store, order);
  const maxAttempts = job.opts.attempts ?? 3;
  const isLastAttempt = job.attemptsMade + 1 >= maxAttempts;

  const fail = async (message: string, unrecoverable: boolean): Promise<never> => {
    await recordNotifyEvent({
      tenantId,
      orderId,
      type: 'notification_failed',
      notifyEvent: event,
      channel,
      message,
    });
    if (unrecoverable) {
      throw new UnrecoverableError(message);
    }
    throw new Error(message);
  };

  try {
    if (channel === 'email') {
      const hasChannel = await (deps.hasEmailChannel ?? defaultHasEmailChannel)(tenantId);
      if (hasChannel) {
        const send = deps.sendEmailViaChannel ?? sendTenantEmail;
        await send(tenantId, order.buyerEmail, text, subject);
      } else {
        const systemConfigured =
          deps.isSystemMailConfigured?.() ?? isSystemMailConfigured();
        if (!systemConfigured) {
          await fail('No hay un email configurado para enviar avisos', true);
        }
        const sendMail = deps.sendSystemMail ?? sendSystemMail;
        await sendMail({
          to: order.buyerEmail,
          subject,
          text,
          link,
        });
      }
    } else {
      const hasWa = await (deps.hasWhatsAppChannel ?? defaultHasWhatsAppChannel)(tenantId);
      if (!hasWa) {
        await fail('No hay un canal de WhatsApp configurado para enviar avisos', true);
      }
      const phone = normalizeWhatsAppNumber(order.buyerPhone);
      if (!phone) {
        await fail('Número de WhatsApp del comprador inválido', true);
        return;
      }
      const status =
        (await (deps.getWhatsAppStatus ?? ((id: string) => whatsAppAdapter.getStatus(id)))(
          tenantId,
        )) ?? 'disconnected';
      if (status !== 'connected') {
        throw new Error('El cliente de WhatsApp no está conectado');
      }
      const send =
        deps.sendWhatsApp ??
        ((id: string, to: string, body: string) => whatsAppAdapter.sendMessage(id, to, body));
      await send(tenantId, phone, text);
    }

    // El mensaje ya salió: si falla el registro, no reintentar (duplicaría el aviso).
    try {
      await recordNotifyEvent({
        tenantId,
        orderId,
        type: 'notification_sent',
        notifyEvent: event,
        channel,
      });
    } catch (recordError) {
      console.error(
        `Aviso ${event}/${channel} del pedido ${orderId} enviado, pero no se pudo registrar`,
        recordError instanceof Error ? recordError.message : recordError,
      );
    }
  } catch (error) {
    if (error instanceof UnrecoverableError) {
      throw error;
    }
    const message = truncateMessage(
      error instanceof Error ? error.message : 'No se pudo enviar el aviso',
    );
    if (isLastAttempt) {
      await recordNotifyEvent({
        tenantId,
        orderId,
        type: 'notification_failed',
        notifyEvent: event,
        channel,
        message,
      });
    }
    throw error instanceof Error ? error : new Error(message);
  }
}
