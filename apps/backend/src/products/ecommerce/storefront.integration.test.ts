import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../../db/prisma';
import type { FetchLike } from '../../lib/mercadopago';
import {
  setStoreNotifyEmailQueue,
  setStoreNotifyWhatsAppQueue,
  type StoreNotifyJobData,
} from '../../queues/store-notify';
import { expirePendingOrders, setOrderPaymentFetch } from './order-payment';
import { TEST_PASSWORD } from '../../test-support/passwords';

/** Cola no-op para que syncOrderPayment no deje conexiones Redis abiertas. */
function noopNotifyQueue() {
  return {
    async add(_name: string, _data: StoreNotifyJobData, _opts?: { jobId?: string }) {
      return { id: 'noop' };
    },
    async close() {},
    async getJob() {
      return undefined;
    },
  };
}

/**
 * Tests de integración de la tienda pública, checkout y pagos (fase E2).
 * Requieren DATABASE_URL (crm-test-pg en el puerto 5433).
 */

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';
process.env.PUBLIC_APP_URL ??= 'https://app.test';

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

    const paymentMatch = url.match(/\/v1\/payments\/([^/?]+)$/);
    if (paymentMatch && method === 'GET') {
      const payment = state.payments.find((p) => p.id === paymentMatch[1]);
      if (!payment) return jsonResponse(404, { message: 'not found' });
      return jsonResponse(200, payment);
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

async function setupPublishedStore(
  app: FastifyInstance,
  opts: {
    withPayment?: boolean;
    stock?: number;
    price?: number;
    mpState?: MpState;
  } = {},
) {
  const mpState = opts.mpState ?? { preferences: [], payments: [] };
  const mpFetch = createMpMock(mpState);
  // Reconstruir app con mock si hace falta
  await app.close();
  const fresh = await buildTestApp(mpFetch);

  const account = await registerTenant(fresh, 'Storefront Tenant');
  await enableEcommerce(account.tenantId);
  const auth = { authorization: `Bearer ${account.token}` };
  const slug = uniqueSlug('pub');

  const storeRes = await fresh.inject({
    method: 'PUT',
    url: '/store',
    headers: auth,
    payload: {
      name: 'Tienda Pública',
      slug,
      currency: 'ARS',
      status: 'published',
      pickupEnabled: true,
      pickupAddress: 'Calle 1',
      shippingEnabled: true,
      shippingCost: 500,
      contactEmail: 'tienda@example.com',
      contactPhone: '1100000000',
    },
  });
  assert.equal(storeRes.statusCode, 200, storeRes.body);
  const store = storeRes.json<{ id: string; slug: string; shippingCost: number }>();
  assert.equal(store.shippingCost, 500);

  const productRes = await fresh.inject({
    method: 'POST',
    url: '/store/products',
    headers: auth,
    payload: {
      name: 'Remera',
      description: 'Algodón',
      status: 'active',
      variants: [
        {
          sku: `SKU-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          price: opts.price ?? 1000,
          attributes: { talle: 'M', color: 'Negro' },
          stock: opts.stock ?? 5,
        },
      ],
    },
  });
  assert.equal(productRes.statusCode, 201, productRes.body);
  const product = productRes.json<{
    id: string;
    slug: string;
    variants: { id: string; stock: number; price: number }[];
  }>();

  // Producto draft (no debe aparecer)
  await fresh.inject({
    method: 'POST',
    url: '/store/products',
    headers: auth,
    payload: {
      name: 'Borrador',
      status: 'draft',
      variants: [
        {
          sku: `DRAFT-${Date.now()}`,
          price: 50,
          stock: 10,
        },
      ],
    },
  });

  if (opts.withPayment !== false) {
    const pay = await fresh.inject({
      method: 'PUT',
      url: '/payment-integration',
      headers: auth,
      payload: { accessToken: 'APP_USR-test-token-storefront' },
    });
    assert.equal(pay.statusCode, 200, pay.body);
  }

  return {
    app: fresh,
    auth,
    account,
    store,
    product,
    variantId: product.variants[0]!.id,
    slug,
    mpState,
    mpFetch,
  };
}

describe('ecommerce storefront (integración)', () => {
  let app: FastifyInstance | undefined;

  before(async () => {
    // Asegura que el cliente Prisma conozca Order / campos nuevos.
    await prisma.$queryRaw`SELECT 1`;
    setStoreNotifyEmailQueue(noopNotifyQueue());
    setStoreNotifyWhatsAppQueue(noopNotifyQueue());
  });

  after(() => {
    setStoreNotifyEmailQueue(null);
    setStoreNotifyWhatsAppQueue(null);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    setOrderPaymentFetch(null);
  });

  it('tienda en borrador → 404; publicada → listado solo activos sin stock exacto', async () => {
    app = await buildTestApp(createMpMock({ preferences: [], payments: [] }));
    const { token, tenantId } = await registerTenant(app, 'Draft Store');
    await enableEcommerce(tenantId);
    const auth = { authorization: `Bearer ${token}` };
    const slug = uniqueSlug('draft');

    await app.inject({
      method: 'PUT',
      url: '/store',
      headers: auth,
      payload: { name: 'Borrador', slug, status: 'draft' },
    });

    const draft = await app.inject({ method: 'GET', url: `/public/stores/${slug}` });
    assert.equal(draft.statusCode, 404);
    assert.equal(draft.json<{ error: string }>().error, 'store_not_found');

    const ctx = await setupPublishedStore(app, { stock: 7 });
    app = ctx.app;

    const published = await app.inject({ method: 'GET', url: `/public/stores/${ctx.slug}` });
    assert.equal(published.statusCode, 200, published.body);
    const storeBody = published.json<{
      name: string;
      paymentsEnabled: boolean;
      shippingCost: number;
      categories: unknown[];
    }>();
    assert.equal(storeBody.paymentsEnabled, true);
    assert.equal(storeBody.shippingCost, 500);
    assert.ok(!('tenantId' in storeBody));

    const list = await app.inject({
      method: 'GET',
      url: `/public/stores/${ctx.slug}/products`,
    });
    assert.equal(list.statusCode, 200, list.body);
    const listBody = list.json<{
      products: { name: string; available: boolean; stock?: number }[];
      total: number;
    }>();
    assert.equal(listBody.total, 1);
    assert.equal(listBody.products[0]?.name, 'Remera');
    assert.equal(listBody.products[0]?.available, true);
    assert.equal(listBody.products[0]?.stock, undefined);
    assert.ok(!JSON.stringify(listBody).includes('"stock":'));

    const detail = await app.inject({
      method: 'GET',
      url: `/public/stores/${ctx.slug}/products/${ctx.product.slug}`,
    });
    assert.equal(detail.statusCode, 200, detail.body);
    const detailBody = detail.json<{
      variants: { available: boolean; maxQuantity: number; stock?: number }[];
    }>();
    assert.equal(detailBody.variants[0]?.available, true);
    assert.equal(detailBody.variants[0]?.maxQuantity, 7);
    assert.equal(detailBody.variants[0]?.stock, undefined);
  });

  it('quote recorta cantidades; checkout reserva stock y crea movimientos', async () => {
    app = await buildTestApp();
    const ctx = await setupPublishedStore(app, { stock: 3, price: 1500 });
    app = ctx.app;

    const quote = await app.inject({
      method: 'POST',
      url: `/public/stores/${ctx.slug}/cart/quote`,
      payload: {
        items: [
          { variantId: ctx.variantId, quantity: 99 },
          { variantId: '00000000-0000-0000-0000-000000000099', quantity: 1 },
        ],
      },
    });
    assert.equal(quote.statusCode, 200, quote.body);
    const quoteBody = quote.json<{
      items: { quantity: number; maxQuantity: number; unitPrice: number }[];
      subtotal: number;
    }>();
    assert.equal(quoteBody.items.length, 1);
    assert.equal(quoteBody.items[0]?.maxQuantity, 3);
    assert.equal(quoteBody.items[0]?.quantity, 3);
    assert.equal(quoteBody.subtotal, 4500);

    const checkout = await app.inject({
      method: 'POST',
      url: `/public/stores/${ctx.slug}/checkout`,
      payload: {
        items: [{ variantId: ctx.variantId, quantity: 2 }],
        buyer: { name: 'Ana', email: 'ana@example.com', phone: '111' },
        shippingMethod: 'pickup',
      },
    });
    assert.equal(checkout.statusCode, 201, checkout.body);
    const order = checkout.json<{
      orderNumber: number;
      publicToken: string;
      paymentUrl: string;
    }>();
    assert.ok(order.publicToken.length === 64);
    assert.ok(order.paymentUrl.includes('mercadopago'));

    const variant = await prisma.productVariant.findUniqueOrThrow({
      where: { id: ctx.variantId },
    });
    assert.equal(variant.stock, 1);

    const movements = await prisma.stockMovement.findMany({
      where: { variantId: ctx.variantId, reason: 'sale' },
    });
    assert.ok(movements.some((m) => m.delta === -2 && m.note?.includes('Pedido #')));
  });

  it('dos checkouts por la última unidad → uno 409; precio manipulado no se usa', async () => {
    app = await buildTestApp();
    const ctx = await setupPublishedStore(app, { stock: 1, price: 2000 });
    app = ctx.app;

    const buyer = {
      buyer: { name: 'Bob', email: 'bob@example.com', phone: '222' },
      shippingMethod: 'pickup' as const,
    };

    const [a, b] = await Promise.all([
      app!.inject({
        method: 'POST',
        url: `/public/stores/${ctx.slug}/checkout`,
        payload: { items: [{ variantId: ctx.variantId, quantity: 1 }], ...buyer },
      }),
      app!.inject({
        method: 'POST',
        url: `/public/stores/${ctx.slug}/checkout`,
        payload: {
          items: [{ variantId: ctx.variantId, quantity: 1 }],
          buyer: { name: 'Cara', email: 'cara@example.com', phone: '333' },
          shippingMethod: 'pickup',
        },
      }),
    ]);

    const codes = [a.statusCode, b.statusCode].sort();
    assert.deepEqual(codes, [201, 409]);
    const failed = a.statusCode === 409 ? a : b;
    assert.equal(failed.json<{ error: string }>().error, 'out_of_stock');

    const dbOrder = await prisma.order.findFirst({
      where: { storeId: ctx.store.id, status: 'pending_payment' },
    });
    assert.ok(dbOrder);
    assert.equal(Number(dbOrder.total), 2000);

    // El cliente no manda precio; si lo intentara en quote, se ignora (no hay campo price).
    assert.equal(ctx.mpState.preferences[0]?.amount, 2000);
  });

  it('sin PaymentIntegration → 409 payments_not_configured', async () => {
    app = await buildTestApp();
    const ctx = await setupPublishedStore(app, { withPayment: false, stock: 2 });
    app = ctx.app;

    const res = await app.inject({
      method: 'POST',
      url: `/public/stores/${ctx.slug}/checkout`,
      payload: {
        items: [{ variantId: ctx.variantId, quantity: 1 }],
        buyer: { name: 'Dan', email: 'dan@example.com', phone: '444' },
        shippingMethod: 'pickup',
      },
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json<{ error: string }>().error, 'payments_not_configured');
  });

  it('webhook con pago aprobado de monto correcto → paid; monto distinto → pendiente', async () => {
    app = await buildTestApp();
    const ctx = await setupPublishedStore(app, { stock: 4, price: 1000 });
    app = ctx.app;

    const checkout = await app.inject({
      method: 'POST',
      url: `/public/stores/${ctx.slug}/checkout`,
      payload: {
        items: [{ variantId: ctx.variantId, quantity: 1 }],
        buyer: { name: 'Eve', email: 'eve@example.com', phone: '555' },
        shippingMethod: 'pickup',
      },
    });
    assert.equal(checkout.statusCode, 201, checkout.body);
    const { publicToken } = checkout.json<{ publicToken: string }>();
    const order = await prisma.order.findUniqueOrThrow({ where: { publicToken } });

    // Monto incorrecto
    ctx.mpState.payments.push({
      id: 'pay_wrong',
      status: 'approved',
      external_reference: order.id,
      transaction_amount: 1,
      currency_id: 'ARS',
    });
    const wrong = await app.inject({
      method: 'POST',
      url: `/public/mp/webhook/${ctx.store.id}`,
      payload: { data: { id: 'pay_wrong' } },
    });
    assert.equal(wrong.statusCode, 200);
    assert.equal(
      (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status,
      'pending_payment',
    );

    // Monto correcto
    ctx.mpState.payments.push({
      id: 'pay_ok',
      status: 'approved',
      external_reference: order.id,
      transaction_amount: 1000,
      currency_id: 'ARS',
    });
    const ok = await app.inject({
      method: 'POST',
      url: `/public/mp/webhook/${ctx.store.id}`,
      payload: { data: { id: 'pay_ok' } },
    });
    assert.equal(ok.statusCode, 200);
    const paid = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(paid.status, 'paid');
    assert.equal(paid.mpPaymentId, 'pay_ok');
    assert.ok(paid.paidAt);
  });

  it('webhook con pedido de otra tienda → ignorado', async () => {
    app = await buildTestApp();
    const ctx = await setupPublishedStore(app, { stock: 2, price: 800 });
    app = ctx.app;

    const checkout = await app.inject({
      method: 'POST',
      url: `/public/stores/${ctx.slug}/checkout`,
      payload: {
        items: [{ variantId: ctx.variantId, quantity: 1 }],
        buyer: { name: 'Frank', email: 'frank@example.com', phone: '666' },
        shippingMethod: 'pickup',
      },
    });
    const { publicToken } = checkout.json<{ publicToken: string }>();
    const order = await prisma.order.findUniqueOrThrow({ where: { publicToken } });

    ctx.mpState.payments.push({
      id: 'pay_other',
      status: 'approved',
      external_reference: order.id,
      transaction_amount: 800,
      currency_id: 'ARS',
    });

    const otherStoreId = '00000000-0000-4000-8000-000000000001';
    const res = await app.inject({
      method: 'POST',
      url: `/public/mp/webhook/${otherStoreId}`,
      payload: { data: { id: 'pay_other' } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(
      (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status,
      'pending_payment',
    );
  });

  it('vencimiento devuelve el stock', async () => {
    app = await buildTestApp();
    const ctx = await setupPublishedStore(app, { stock: 5, price: 1000 });
    app = ctx.app;

    const checkout = await app.inject({
      method: 'POST',
      url: `/public/stores/${ctx.slug}/checkout`,
      payload: {
        items: [{ variantId: ctx.variantId, quantity: 2 }],
        buyer: { name: 'Gina', email: 'gina@example.com', phone: '777' },
        shippingMethod: 'pickup',
      },
    });
    assert.equal(checkout.statusCode, 201, checkout.body);
    const { publicToken } = checkout.json<{ publicToken: string }>();
    const order = await prisma.order.findUniqueOrThrow({ where: { publicToken } });

    assert.equal(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: ctx.variantId } })).stock,
      3,
    );

    await prisma.order.update({
      where: { id: order.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const expired = await expirePendingOrders();
    assert.ok(expired >= 1);

    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(after.status, 'cancelled');
    assert.equal(after.cancelReason, 'payment_expired');
    assert.equal(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: ctx.variantId } })).stock,
      5,
    );
    const cancelMovements = await prisma.stockMovement.findMany({
      where: { variantId: ctx.variantId, reason: 'cancellation' },
    });
    assert.ok(cancelMovements.some((m) => m.delta === 2));
  });

  it('GET /public/orders/:token no expone datos internos', async () => {
    app = await buildTestApp();
    const ctx = await setupPublishedStore(app, { stock: 3, price: 1200 });
    app = ctx.app;

    const checkout = await app.inject({
      method: 'POST',
      url: `/public/stores/${ctx.slug}/checkout`,
      payload: {
        items: [{ variantId: ctx.variantId, quantity: 1 }],
        buyer: { name: 'Hugo', email: 'hugo@example.com', phone: '888' },
        shippingMethod: 'shipping',
        shippingAddress: {
          street: 'Falsa 123',
          city: 'CABA',
          province: 'BA',
          postalCode: '1000',
        },
      },
    });
    assert.equal(checkout.statusCode, 201, checkout.body);
    const { publicToken } = checkout.json<{ publicToken: string }>();

    const res = await app.inject({
      method: 'GET',
      url: `/public/orders/${publicToken}`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<Record<string, unknown>>();
    assert.equal(body.number, 1);
    assert.equal(body.status, 'pending_payment');
    assert.ok(typeof body.paymentUrl === 'string');
    assert.ok(!('id' in body));
    assert.ok(!('tenantId' in body));
    assert.ok(!('contactId' in body));
    assert.ok(!('mpPreferenceId' in body));
    const raw = res.body;
    assert.ok(!raw.includes(ctx.account.tenantId));
    assert.ok(!raw.includes(ctx.variantId));
  });

  it('panel lista y cancela; aislamiento entre tenants', async () => {
    app = await buildTestApp();
    const ctx = await setupPublishedStore(app, { stock: 5, price: 900 });
    app = ctx.app;

    const checkout = await app.inject({
      method: 'POST',
      url: `/public/stores/${ctx.slug}/checkout`,
      payload: {
        items: [{ variantId: ctx.variantId, quantity: 1 }],
        buyer: { name: 'Iris', email: 'iris@example.com', phone: '999' },
        shippingMethod: 'pickup',
      },
    });
    assert.equal(checkout.statusCode, 201, checkout.body);
    const dbOrder = await prisma.order.findFirstOrThrow({
      where: { storeId: ctx.store.id },
    });

    const list = await app.inject({
      method: 'GET',
      url: '/store/orders',
      headers: ctx.auth,
    });
    assert.equal(list.statusCode, 200, list.body);
    const listed = list.json<{ orders: { id: string; number: number }[] }>();
    assert.equal(listed.orders.length, 1);
    assert.equal(listed.orders[0]?.id, dbOrder.id);

    const detail = await app.inject({
      method: 'GET',
      url: `/store/orders/${dbOrder.id}`,
      headers: ctx.auth,
    });
    assert.equal(detail.statusCode, 200, detail.body);

    // Otro tenant no ve el pedido
    const other = await registerTenant(app, 'Other Tenant');
    await enableEcommerce(other.tenantId);
    const isolated = await app.inject({
      method: 'GET',
      url: '/store/orders',
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert.equal(isolated.statusCode, 200);
    assert.equal(isolated.json<{ orders: unknown[] }>().orders.length, 0);

    const steal = await app.inject({
      method: 'GET',
      url: `/store/orders/${dbOrder.id}`,
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert.equal(steal.statusCode, 404);

    const cancel = await app.inject({
      method: 'POST',
      url: `/store/orders/${dbOrder.id}/cancel`,
      headers: ctx.auth,
      payload: { reason: 'cliente se arrepintió' },
    });
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(cancel.json<{ status: string }>().status, 'cancelled');
    assert.equal(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: ctx.variantId } })).stock,
      5,
    );
  });
});
