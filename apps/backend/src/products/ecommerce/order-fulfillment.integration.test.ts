import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../../db/prisma';
import type { FetchLike } from '../../lib/mercadopago';
import {
  cancelOrderInTransaction,
  expirePendingOrders,
  setOrderPaymentFetch,
  syncOrderPayment,
} from './order-payment';
import { Queue } from 'bullmq';
import { enqueueOrderNotification } from './order-notifications';
import {
  setStoreNotifyEmailQueue,
  setStoreNotifyWhatsAppQueue,
  storeNotifyJobId,
  type StoreNotifyJobData,
} from '../../queues/store-notify';
import { TEST_PASSWORD } from '../../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';
process.env.PUBLIC_APP_URL ??= 'https://app.test';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6380';

type MockJob = { id: string; data: StoreNotifyJobData };
type MockQueue = {
  jobs: MockJob[];
  add: (
    name: string,
    data: StoreNotifyJobData,
    opts?: { jobId?: string },
  ) => Promise<{ id: string }>;
  close: () => Promise<void>;
  getJob: (id: string) => Promise<MockJob | undefined>;
};

function createMockQueue(): MockQueue {
  const jobs: MockJob[] = [];
  return {
    jobs,
    async add(_name, data, opts) {
      const id = opts?.jobId ?? `${Date.now()}`;
      // BullMQ real ignora en silencio un jobId duplicado.
      const dup = jobs.find((j) => j.id === id);
      if (dup) return dup;
      const job = { id, data };
      jobs.push(job);
      return job;
    },
    async close() {},
    async getJob(id) {
      return jobs.find((j) => j.id === id);
    },
  };
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
}

function uniqueSlug(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(
    0,
    40,
  );
}

function tenantIdFromToken(token: string): string {
  const payload = token.split('.')[1];
  assert.ok(payload);
  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    tenantId?: string;
  };
  assert.equal(typeof parsed.tenantId, 'string');
  return parsed.tenantId!;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type MpState = {
  preferences: { id: string; external_reference: string; amount: number }[];
  payments: {
    id: string;
    status: string;
    external_reference: string;
    transaction_amount: number;
    currency_id: string;
  }[];
};

function createMpMock(state: MpState): FetchLike {
  return async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.includes('/checkout/preferences') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        external_reference?: string;
        items?: { unit_price: number; quantity: number }[];
      };
      const id = `pref_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const amount = (body.items ?? []).reduce(
        (sum, item) => sum + item.unit_price * item.quantity,
        0,
      );
      state.preferences.push({
        id,
        external_reference: body.external_reference ?? '',
        amount,
      });
      return jsonResponse(201, {
        id,
        init_point: `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${id}`,
      });
    }
    if (url.includes('/v1/payments/search')) {
      const u = new URL(url);
      const ref = u.searchParams.get('external_reference') ?? '';
      const results = state.payments.filter((p) => p.external_reference === ref);
      return jsonResponse(200, { results });
    }
    return jsonResponse(500, { message: `unexpected MP call: ${method} ${url}` });
  };
}

async function buildTestApp(mpFetch?: FetchLike): Promise<FastifyInstance> {
  const { buildApp } = await import('../../app');
  return buildApp({
    jwtSecret: process.env.JWT_SECRET!,
    logger: false,
    mercadoPagoFetch: mpFetch,
  });
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = uniqueEmail(companyName.replace(/\s+/g, '').toLowerCase());
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      companyName,
      name: 'Admin',
      email,
      password: TEST_PASSWORD,
      acceptedTerms: true,
    },
  });
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const token = res.json<{ token: string }>().token;
  return { token, email, tenantId: tenantIdFromToken(token) };
}

async function enableEcommerce(tenantId: string): Promise<void> {
  await prisma.tenantProduct.upsert({
    where: { tenantId_product: { tenantId, product: 'ecommerce' } },
    create: { tenantId, product: 'ecommerce', status: 'active' },
    update: { status: 'active' },
  });
}

async function setupStore(
  opts: { shippingMethod?: 'pickup' | 'shipping'; stock?: number } = {},
) {
  const mpState: MpState = { preferences: [], payments: [] };
  const mpFetch = createMpMock(mpState);
  const app = await buildTestApp(mpFetch);
  const account = await registerTenant(app, 'Fulfillment Tenant');
  await enableEcommerce(account.tenantId);
  const auth = { authorization: `Bearer ${account.token}` };
  const slug = uniqueSlug('ful');

  const storeRes = await app.inject({
    method: 'PUT',
    url: '/store',
    headers: auth,
    payload: {
      name: 'Tienda Fulfillment',
      slug,
      currency: 'ARS',
      status: 'published',
      pickupEnabled: true,
      pickupAddress: 'Local 1',
      shippingEnabled: true,
      shippingCost: 200,
      notifyEmail: true,
      notifyWhatsApp: false,
    },
  });
  assert.equal(storeRes.statusCode, 200, storeRes.body);
  const store = storeRes.json<{
    id: string;
    slug: string;
    notifyEmail: boolean;
    notifyWhatsApp: boolean;
  }>();
  assert.equal(store.notifyEmail, true);

  const productRes = await app.inject({
    method: 'POST',
    url: '/store/products',
    headers: auth,
    payload: {
      name: 'Producto',
      status: 'active',
      variants: [
        {
          sku: `SKU-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          price: 1000,
          stock: opts.stock ?? 10,
        },
      ],
    },
  });
  assert.equal(productRes.statusCode, 201, productRes.body);
  const product = productRes.json<{ variants: { id: string }[] }>();

  await app.inject({
    method: 'PUT',
    url: '/payment-integration',
    headers: auth,
    payload: { accessToken: 'APP_USR-test-fulfillment' },
  });

  const shippingMethod = opts.shippingMethod ?? 'shipping';
  const checkoutPayload: Record<string, unknown> = {
    items: [{ variantId: product.variants[0]!.id, quantity: 1 }],
    buyer: { name: 'Buyer', email: 'buyer@example.com', phone: '1123456789' },
    shippingMethod,
  };
  if (shippingMethod === 'shipping') {
    checkoutPayload.shippingAddress = {
      street: 'Falsa 123',
      city: 'CABA',
      province: 'BA',
      postalCode: '1000',
    };
  }

  const checkout = await app.inject({
    method: 'POST',
    url: `/public/stores/${slug}/checkout`,
    payload: checkoutPayload,
  });
  assert.equal(checkout.statusCode, 201, checkout.body);
  const { publicToken } = checkout.json<{ publicToken: string }>();
  const order = await prisma.order.findUniqueOrThrow({ where: { publicToken } });

  // Marcar como pagado directamente (sin pasar por MP) para tests de fulfillment
  await prisma.order.update({
    where: { id: order.id },
    data: { status: 'paid', paidAt: new Date(), mpPaymentId: 'pay_test' },
  });

  return {
    app,
    auth,
    account,
    store,
    slug,
    variantId: product.variants[0]!.id,
    orderId: order.id,
    publicToken,
    mpState,
    mpFetch,
  };
}

describe('ecommerce order fulfillment E3 (integración)', () => {
  let app: FastifyInstance | undefined;
  let emailQ: MockQueue;
  let waQ: MockQueue;

  before(() => {
    emailQ = createMockQueue();
    waQ = createMockQueue();
    setStoreNotifyEmailQueue(emailQ);
    setStoreNotifyWhatsAppQueue(waQ);
  });

  afterEach(async () => {
    emailQ.jobs.length = 0;
    waQ.jobs.length = 0;
    await app?.close();
    app = undefined;
    setOrderPaymentFetch(null);
  });

  after(async () => {
    await emailQ.close();
    await waQ.close();
    setStoreNotifyEmailQueue(null);
    setStoreNotifyWhatsAppQueue(null);
  });

  it('flujo envío: paid → preparing → shipped → delivered; salteo permitido', async () => {
    const ctx = await setupStore({ shippingMethod: 'shipping' });
    app = ctx.app;

    const toPreparing = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'preparing', note: 'armando' },
    });
    assert.equal(toPreparing.statusCode, 200, toPreparing.body);
    assert.equal(toPreparing.json<{ status: string }>().status, 'preparing');
    assert.ok(toPreparing.json<{ preparingAt: string }>().preparingAt);
    assert.ok(
      toPreparing.json<{ events: { type: string; status: string }[] }>().events.some(
        (e) => e.type === 'status_changed' && e.status === 'preparing',
      ),
    );
    // preparing no encola avisos
    assert.equal(emailQ.jobs.length, 0);

    const toShipped = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: {
        status: 'shipped',
        trackingCode: 'TRACK-1',
        trackingUrl: 'https://track.example/1',
      },
    });
    assert.equal(toShipped.statusCode, 200, toShipped.body);
    assert.equal(toShipped.json<{ status: string; trackingCode: string }>().trackingCode, 'TRACK-1');
    assert.equal(emailQ.jobs.length, 1);
    assert.equal(emailQ.jobs[0]?.data.event, 'shipped');
    assert.equal(emailQ.jobs[0]?.id, storeNotifyJobId(ctx.orderId, 'shipped', 'email'));

    const toDelivered = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'delivered' },
    });
    assert.equal(toDelivered.statusCode, 200, toDelivered.body);
    assert.equal(toDelivered.json<{ status: string }>().status, 'delivered');
  });

  it('flujo retiro: paid → ready_for_pickup (salteo); shipped en retiro → 409', async () => {
    const ctx = await setupStore({ shippingMethod: 'pickup' });
    app = ctx.app;

    const skip = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'ready_for_pickup' },
    });
    assert.equal(skip.statusCode, 200, skip.body);
    assert.equal(skip.json<{ status: string }>().status, 'ready_for_pickup');
    assert.ok(emailQ.jobs.some((j) => j.data.event === 'ready_for_pickup'));

    // Crear otro pedido paid para probar shipped inválido
    const ctx2 = await setupStore({ shippingMethod: 'pickup' });
    await app.close();
    app = ctx2.app;

    const bad = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx2.orderId}/status`,
      headers: ctx2.auth,
      payload: { status: 'shipped' },
    });
    assert.equal(bad.statusCode, 409);
    assert.equal(bad.json<{ error: string }>().error, 'invalid_transition');
  });

  it('tracking solo con shipped; PUT tracking en paid → 409', async () => {
    const ctx = await setupStore({ shippingMethod: 'shipping' });
    app = ctx.app;

    const withTracking = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'preparing', trackingCode: 'X' },
    });
    assert.equal(withTracking.statusCode, 409);

    const put = await app.inject({
      method: 'PUT',
      url: `/store/orders/${ctx.orderId}/tracking`,
      headers: ctx.auth,
      payload: { trackingCode: 'A', trackingUrl: null },
    });
    assert.equal(put.statusCode, 409);
  });

  it('desde pending_payment / delivered → 409; aislamiento tenant 404', async () => {
    const ctx = await setupStore({ shippingMethod: 'shipping' });
    app = ctx.app;

    await prisma.order.update({
      where: { id: ctx.orderId },
      data: { status: 'pending_payment', paidAt: null },
    });
    const pending = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'preparing' },
    });
    assert.equal(pending.statusCode, 409);

    await prisma.order.update({
      where: { id: ctx.orderId },
      data: { status: 'delivered', paidAt: new Date(), deliveredAt: new Date() },
    });
    const delivered = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'shipped' },
    });
    assert.equal(delivered.statusCode, 409);

    const other = await registerTenant(app, 'Other Ful');
    await enableEcommerce(other.tenantId);
    const steal = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: { authorization: `Bearer ${other.token}` },
      payload: { status: 'preparing' },
    });
    assert.equal(steal.statusCode, 404);
  });

  it('cancelación desde preparing devuelve stock y encola cancelled', async () => {
    const ctx = await setupStore({ shippingMethod: 'pickup', stock: 5 });
    app = ctx.app;

    await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'preparing' },
    });
    emailQ.jobs.length = 0;

    assert.equal(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: ctx.variantId } })).stock,
      4,
    );

    const cancel = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/cancel`,
      headers: ctx.auth,
      payload: { reason: 'sin stock real' },
    });
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(cancel.json<{ status: string }>().status, 'cancelled');
    assert.equal(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: ctx.variantId } })).stock,
      5,
    );
    assert.ok(emailQ.jobs.some((j) => j.data.event === 'cancelled'));
  });

  it('encola según notifyEmail/notifyWhatsApp; jobId idempotente', async () => {
    const ctx = await setupStore({ shippingMethod: 'shipping' });
    app = ctx.app;

    await prisma.store.update({
      where: { id: ctx.store.id },
      data: { notifyEmail: true, notifyWhatsApp: true },
    });

    const queued = await enqueueOrderNotification(ctx.orderId, 'paid');
    assert.deepEqual(queued.sort(), ['email', 'whatsapp']);
    assert.equal(emailQ.jobs.length, 1);
    assert.equal(waQ.jobs.length, 1);

    // Segunda vez: jobId idempotente (BullMQ ignora el duplicado → no duplica)
    const queued2 = await enqueueOrderNotification(ctx.orderId, 'paid');
    assert.deepEqual(queued2.sort(), ['email', 'whatsapp']);
    assert.equal(emailQ.jobs.length, 1);
    assert.equal(waQ.jobs.length, 1);
  });

  it('jobId sin ":" (BullMQ rechaza ids custom con ":")', () => {
    for (const resend of [false, true]) {
      const id = storeNotifyJobId('o-1', 'shipped', 'whatsapp', resend);
      assert.ok(!id.includes(':'), id);
    }
  });

  it('BullMQ real acepta los jobId (normal y resend)', async (t) => {
    const queue = new Queue(`zz-store-notify-test-${Date.now()}`, {
      connection: {
        url: process.env.REDIS_URL,
        maxRetriesPerRequest: null,
        connectTimeout: 1500,
        retryStrategy: () => null,
      },
    });
    queue.on('error', () => {});
    try {
      await queue.waitUntilReady();
    } catch {
      t.skip('Redis no disponible');
      await queue.close().catch(() => {});
      return;
    }
    try {
      for (const resend of [false, true]) {
        const id = storeNotifyJobId('11111111-1111-1111-1111-111111111111', 'paid', 'email', resend);
        const job = await queue.add('notify', {}, { jobId: id });
        assert.equal(job.id, id);
      }
    } finally {
      await queue.obliterate({ force: true }).catch(() => {});
      await queue.close();
    }
  });

  it('/notify responde 503 queue_unavailable si falla el encolado', async () => {
    const ctx = await setupStore({ shippingMethod: 'pickup' });
    app = ctx.app;
    await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'ready_for_pickup' },
    });
    const broken = { ...createMockQueue(), add: async () => { throw new Error('redis caído'); } };
    setStoreNotifyEmailQueue(broken);
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/store/orders/${ctx.orderId}/notify`,
        headers: ctx.auth,
        payload: { event: 'ready_for_pickup' },
      });
      assert.equal(res.statusCode, 503, res.body);
      assert.equal(res.json<{ error: string }>().error, 'queue_unavailable');
    } finally {
      setStoreNotifyEmailQueue(emailQ);
    }
  });

  it('cancelar con el pedido cambiado en paralelo → invalid_status y sin tocar stock', async () => {
    const ctx = await setupStore({ shippingMethod: 'pickup', stock: 5 });
    app = ctx.app;
    await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'preparing' },
    });
    const tenantId = tenantIdFromToken(ctx.auth.authorization.replace(/^Bearer /, ''));

    const result = await prisma.$transaction(async (tx) => {
      const racing = new Proxy(tx, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== 'order') return value;
          return new Proxy(value as object, {
            get(orderTarget, method) {
              const fn = Reflect.get(orderTarget, method) as (...a: unknown[]) => unknown;
              if (method !== 'findFirst') return fn.bind(orderTarget);
              return async (...args: unknown[]) => {
                const read = await fn.apply(orderTarget, args);
                // Otro agente lo marca como listo mientras se cancela.
                await prisma.order.update({
                  where: { id: ctx.orderId },
                  data: { status: 'ready_for_pickup' },
                });
                return read;
              };
            },
          });
        },
      });
      return cancelOrderInTransaction(racing as typeof tx, ctx.orderId, tenantId, null);
    });

    assert.deepEqual(result, { ok: false, error: 'invalid_status' });
    const order = await prisma.order.findUniqueOrThrow({ where: { id: ctx.orderId } });
    assert.equal(order.status, 'ready_for_pickup');
    assert.equal(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: ctx.variantId } })).stock,
      4,
    );
  });

  it('syncOrderPayment encola paid; vencimiento no encola', async () => {
    const ctx = await setupStore({ shippingMethod: 'pickup' });
    app = ctx.app;

    // Volver a pending y sincronizar pago
    await prisma.order.update({
      where: { id: ctx.orderId },
      data: {
        status: 'pending_payment',
        paidAt: null,
        mpPaymentId: null,
      },
    });
    // Re-reservar stock (setup ya descontó 1)
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: ctx.orderId },
      include: { items: true },
    });
    ctx.mpState.payments.push({
      id: 'pay_sync',
      status: 'approved',
      external_reference: ctx.orderId,
      transaction_amount: Number(order.total),
      currency_id: 'ARS',
    });
    setOrderPaymentFetch(ctx.mpFetch);
    emailQ.jobs.length = 0;

    const result = await syncOrderPayment(ctx.orderId, ctx.mpFetch);
    assert.equal(result, 'paid');
    assert.ok(emailQ.jobs.some((j) => j.data.event === 'paid'));
    const events = await prisma.orderEvent.findMany({ where: { orderId: ctx.orderId } });
    assert.ok(events.some((e) => e.type === 'status_changed' && e.status === 'paid'));

    // Vencimiento
    emailQ.jobs.length = 0;
    const pending = await prisma.order.create({
      data: {
        tenantId: ctx.account.tenantId,
        storeId: ctx.store.id,
        number: 99,
        publicToken: `exp-${Date.now()}`,
        status: 'pending_payment',
        buyerName: 'X',
        buyerEmail: 'x@example.com',
        buyerPhone: '111',
        shippingMethod: 'pickup',
        subtotal: 10,
        shippingCost: 0,
        total: 10,
        currency: 'ARS',
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    await expirePendingOrders();
    assert.equal(
      (await prisma.order.findUniqueOrThrow({ where: { id: pending.id } })).status,
      'cancelled',
    );
    assert.equal(emailQ.jobs.length, 0);
    const expEvents = await prisma.orderEvent.findMany({ where: { orderId: pending.id } });
    assert.ok(expEvents.some((e) => e.type === 'status_changed' && e.status === 'cancelled'));
  });

  it('GET público incluye timestamps y tracking; sin events', async () => {
    const ctx = await setupStore({ shippingMethod: 'shipping' });
    app = ctx.app;

    await prisma.order.update({
      where: { id: ctx.orderId },
      data: {
        status: 'shipped',
        shippedAt: new Date(),
        trackingCode: 'T1',
        trackingUrl: 'https://t.example/1',
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/public/orders/${ctx.publicToken}`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<Record<string, unknown>>();
    assert.equal(body.trackingCode, 'T1');
    assert.equal(body.trackingUrl, 'https://t.example/1');
    assert.ok(typeof body.paidAt === 'string');
    assert.ok(typeof body.shippedAt === 'string');
    assert.ok(!('events' in body));
  });

  it('filtro status=ready_for_pickup y reenvío manual', async () => {
    const ctx = await setupStore({ shippingMethod: 'pickup' });
    app = ctx.app;

    await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/status`,
      headers: ctx.auth,
      payload: { status: 'ready_for_pickup' },
    });

    const list = await app.inject({
      method: 'GET',
      url: '/store/orders?status=ready_for_pickup',
      headers: ctx.auth,
    });
    assert.equal(list.statusCode, 200);
    assert.ok(
      list.json<{ orders: { id: string }[] }>().orders.some((o) => o.id === ctx.orderId),
    );

    emailQ.jobs.length = 0;
    const notify = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/notify`,
      headers: ctx.auth,
      payload: { event: 'ready_for_pickup' },
    });
    assert.equal(notify.statusCode, 200, notify.body);
    assert.deepEqual(notify.json<{ queued: string[] }>().queued, ['email']);
    assert.ok(!emailQ.jobs[0]!.id.includes(':'));
    assert.match(emailQ.jobs[0]!.id, /^[0-9a-f-]{36}_ready_for_pickup_email_\d+$/); // resend agrega timestamp

    const badEvent = await app.inject({
      method: 'POST',
      url: `/store/orders/${ctx.orderId}/notify`,
      headers: ctx.auth,
      payload: { event: 'shipped' },
    });
    assert.equal(badEvent.statusCode, 409);
  });
});
