import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UnrecoverableError } from 'bullmq';
import { normalizeWhatsAppNumber } from '../../channels/whatsapp/phone';
import { buildOrderNotification } from './order-notifications';

process.env.PUBLIC_APP_URL ??= 'https://app.test';

const baseOrder = {
  number: 42,
  publicToken: 'tok-abc',
  total: 1500 as unknown as import('@prisma/client').Prisma.Decimal,
  currency: 'ARS',
  shippingMethod: 'pickup' as const,
  trackingCode: null as string | null,
  trackingUrl: null as string | null,
  cancelReason: null as string | null,
  paidAt: new Date('2026-01-01T12:00:00Z') as Date | null,
  status: 'paid' as const,
};

const baseStore = {
  name: 'Tienda Demo',
  slug: 'tienda-demo',
  pickupAddress: 'Av. Corrientes 1234',
};

describe('normalizeWhatsAppNumber (Argentina)', () => {
  it('antepone 549 a números de 10 dígitos', () => {
    assert.equal(normalizeWhatsAppNumber('11 2345-6789'), '5491123456789');
    assert.equal(normalizeWhatsAppNumber('1123456789'), '5491123456789');
  });

  it('deja números con código de país intactos', () => {
    assert.equal(normalizeWhatsAppNumber('5491123456789'), '5491123456789');
  });

  it('rechaza números inválidos', () => {
    assert.equal(normalizeWhatsAppNumber('123'), null);
    assert.equal(normalizeWhatsAppNumber(''), null);
  });
});

describe('buildOrderNotification', () => {
  it('paid: total y método de entrega', () => {
    const { subject, text } = buildOrderNotification(baseOrder, baseStore, 'paid');
    assert.ok(subject.includes('Tienda Demo'));
    assert.ok(subject.includes('Pedido #42'));
    assert.ok(text.includes('retiro en el local'));
    assert.ok(text.includes('/t/tienda-demo/pedido/tok-abc'));
    assert.ok(text.includes('1500') || text.includes('1.500') || text.includes('$'));
  });

  it('paid con envío', () => {
    const { text } = buildOrderNotification(
      { ...baseOrder, shippingMethod: 'shipping' },
      baseStore,
      'paid',
    );
    assert.ok(text.includes('envío a domicilio'));
  });

  it('shipped: código y link de seguimiento', () => {
    const { subject, text } = buildOrderNotification(
      {
        ...baseOrder,
        shippingMethod: 'shipping',
        trackingCode: 'ANDREANI-1',
        trackingUrl: 'https://seguimiento.example/1',
      },
      baseStore,
      'shipped',
    );
    assert.ok(subject.includes('salió'));
    assert.ok(text.includes('ANDREANI-1'));
    assert.ok(text.includes('https://seguimiento.example/1'));
  });

  it('ready_for_pickup: dirección de retiro', () => {
    const { text } = buildOrderNotification(baseOrder, baseStore, 'ready_for_pickup');
    assert.ok(text.includes('Av. Corrientes 1234'));
    assert.ok(text.includes('listo para retirar'));
  });

  it('delivered', () => {
    const { subject, text } = buildOrderNotification(baseOrder, baseStore, 'delivered');
    assert.ok(subject.includes('entregado'));
    assert.ok(text.includes('entregado'));
  });

  it('cancelled con motivo y aviso de reintegro si estaba pago', () => {
    const { text } = buildOrderNotification(
      { ...baseOrder, cancelReason: 'sin stock', status: 'cancelled' },
      baseStore,
      'cancelled',
    );
    assert.ok(text.includes('sin stock'));
    assert.ok(text.includes('reintegro'));
  });

  it('cancelled sin pago no menciona reintegro', () => {
    const { text } = buildOrderNotification(
      { ...baseOrder, paidAt: null, status: 'cancelled', cancelReason: 'payment_expired' },
      baseStore,
      'cancelled',
    );
    assert.ok(!text.includes('reintegro'));
  });
});

describe('processStoreNotifyJob (deps inyectadas)', () => {
  it('email por canal del tenant → notification_sent', async () => {
    const { processStoreNotifyJob } = await import('./order-notifications');
    const { prisma } = await import('../../db/prisma');

    const tenant = await prisma.tenant.create({
      data: { name: `Notify ${Date.now()}`, plan: 'trial' },
    });
    const store = await prisma.store.create({
      data: {
        tenantId: tenant.id,
        name: 'N',
        slug: `n-${Date.now().toString(36)}`,
        status: 'published',
        notifyEmail: true,
      },
    });
    const order = await prisma.order.create({
      data: {
        tenantId: tenant.id,
        storeId: store.id,
        number: 1,
        publicToken: `pt-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        status: 'paid',
        buyerName: 'Ana',
        buyerEmail: 'ana@example.com',
        buyerPhone: '1123456789',
        shippingMethod: 'pickup',
        subtotal: 100,
        shippingCost: 0,
        total: 100,
        currency: 'ARS',
        expiresAt: new Date(Date.now() + 3600_000),
        paidAt: new Date(),
      },
    });

    let sentTo: string | null = null;
    await processStoreNotifyJob(
      {
        data: {
          orderId: order.id,
          tenantId: tenant.id,
          event: 'paid',
          channel: 'email',
        },
        attemptsMade: 0,
        opts: { attempts: 3 },
      },
      {
        hasEmailChannel: async () => true,
        sendEmailViaChannel: async (_t, to) => {
          sentTo = to;
        },
      },
    );

    assert.equal(sentTo, 'ana@example.com');
    const events = await prisma.orderEvent.findMany({ where: { orderId: order.id } });
    assert.ok(events.some((e) => e.type === 'notification_sent' && e.channel === 'email'));
  });

  it('sin email ni SMTP de plataforma → notification_failed UnrecoverableError', async () => {
    const { processStoreNotifyJob } = await import('./order-notifications');
    const { prisma } = await import('../../db/prisma');

    const tenant = await prisma.tenant.create({
      data: { name: `NotifyFail ${Date.now()}`, plan: 'trial' },
    });
    const store = await prisma.store.create({
      data: {
        tenantId: tenant.id,
        name: 'N',
        slug: `nf-${Date.now().toString(36)}`,
        status: 'published',
      },
    });
    const order = await prisma.order.create({
      data: {
        tenantId: tenant.id,
        storeId: store.id,
        number: 1,
        publicToken: `ptf-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        status: 'paid',
        buyerName: 'Ana',
        buyerEmail: 'ana@example.com',
        buyerPhone: '1123456789',
        shippingMethod: 'pickup',
        subtotal: 100,
        shippingCost: 0,
        total: 100,
        currency: 'ARS',
        expiresAt: new Date(Date.now() + 3600_000),
        paidAt: new Date(),
      },
    });

    await assert.rejects(
      () =>
        processStoreNotifyJob(
          {
            data: {
              orderId: order.id,
              tenantId: tenant.id,
              event: 'paid',
              channel: 'email',
            },
            attemptsMade: 0,
            opts: { attempts: 3 },
          },
          {
            hasEmailChannel: async () => false,
            isSystemMailConfigured: () => false,
          },
        ),
      (err: unknown) => err instanceof UnrecoverableError,
    );

    const events = await prisma.orderEvent.findMany({ where: { orderId: order.id } });
    assert.ok(
      events.some(
        (e) =>
          e.type === 'notification_failed' &&
          (e.message ?? '').includes('No hay un email configurado'),
      ),
    );
  });

  it('fallback SMTP de plataforma cuando no hay canal', async () => {
    const { processStoreNotifyJob } = await import('./order-notifications');
    const { prisma } = await import('../../db/prisma');

    const tenant = await prisma.tenant.create({
      data: { name: `NotifySys ${Date.now()}`, plan: 'trial' },
    });
    const store = await prisma.store.create({
      data: {
        tenantId: tenant.id,
        name: 'N',
        slug: `ns-${Date.now().toString(36)}`,
        status: 'published',
      },
    });
    const order = await prisma.order.create({
      data: {
        tenantId: tenant.id,
        storeId: store.id,
        number: 1,
        publicToken: `pts-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        status: 'paid',
        buyerName: 'Ana',
        buyerEmail: 'ana@example.com',
        buyerPhone: '1123456789',
        shippingMethod: 'pickup',
        subtotal: 100,
        shippingCost: 0,
        total: 100,
        currency: 'ARS',
        expiresAt: new Date(Date.now() + 3600_000),
        paidAt: new Date(),
      },
    });

    let systemTo: string | null = null;
    await processStoreNotifyJob(
      {
        data: {
          orderId: order.id,
          tenantId: tenant.id,
          event: 'paid',
          channel: 'email',
        },
        attemptsMade: 0,
        opts: { attempts: 3 },
      },
      {
        hasEmailChannel: async () => false,
        isSystemMailConfigured: () => true,
        sendSystemMail: async (mail) => {
          systemTo = mail.to;
        },
      },
    );
    assert.equal(systemTo, 'ana@example.com');
  });

  it('WhatsApp con 10 dígitos argentinos → 549… y notification_sent', async () => {
    const { processStoreNotifyJob } = await import('./order-notifications');
    const { prisma } = await import('../../db/prisma');

    const tenant = await prisma.tenant.create({
      data: { name: `NotifyWA ${Date.now()}`, plan: 'trial' },
    });
    const store = await prisma.store.create({
      data: {
        tenantId: tenant.id,
        name: 'N',
        slug: `nw-${Date.now().toString(36)}`,
        status: 'published',
        notifyWhatsApp: true,
      },
    });
    const order = await prisma.order.create({
      data: {
        tenantId: tenant.id,
        storeId: store.id,
        number: 1,
        publicToken: `ptw-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        status: 'shipped',
        buyerName: 'Ana',
        buyerEmail: 'ana@example.com',
        buyerPhone: '11 2345-6789',
        shippingMethod: 'shipping',
        subtotal: 100,
        shippingCost: 0,
        total: 100,
        currency: 'ARS',
        expiresAt: new Date(Date.now() + 3600_000),
        paidAt: new Date(),
        shippedAt: new Date(),
      },
    });

    let waTo: string | null = null;
    await processStoreNotifyJob(
      {
        data: {
          orderId: order.id,
          tenantId: tenant.id,
          event: 'shipped',
          channel: 'whatsapp',
        },
        attemptsMade: 0,
        opts: { attempts: 3 },
      },
      {
        hasWhatsAppChannel: async () => true,
        getWhatsAppStatus: async () => 'connected',
        sendWhatsApp: async (_t, to) => {
          waTo = to;
        },
      },
    );

    assert.equal(waTo, '5491123456789');
    const events = await prisma.orderEvent.findMany({ where: { orderId: order.id } });
    assert.ok(events.some((e) => e.type === 'notification_sent' && e.channel === 'whatsapp'));
  });
});
