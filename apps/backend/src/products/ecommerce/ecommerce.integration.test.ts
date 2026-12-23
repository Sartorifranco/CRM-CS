import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../../db/prisma';
import { LocalDiskStorage, setMediaStorageForTests } from './media-storage';
import { TEST_PASSWORD } from '../../test-support/passwords';

/**
 * Tests de integración del catálogo e-commerce (fase E1).
 * Requieren DATABASE_URL (crm-test-pg en el puerto 5433).
 */

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

// PNG 1×1 válido
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../../app');
  return buildApp({
    jwtSecret: process.env.JWT_SECRET!,
    logger: false,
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

async function enableEcommerce(tenantId: string, plan: string | null = 'pro'): Promise<void> {
  await prisma.tenantProduct.upsert({
    where: { tenantId_product: { tenantId, product: 'ecommerce' } },
    create: {
      tenantId,
      product: 'ecommerce',
      status: 'active',
      plan,
    },
    update: { status: 'active', plan },
  });
}

describe('ecommerce catálogo (integración)', () => {
  let app: FastifyInstance | undefined;
  let mediaDir: string;

  before(async () => {
    mediaDir = await mkdtemp(path.join(tmpdir(), 'kora-media-'));
    process.env.MEDIA_DIR = mediaDir;
    setMediaStorageForTests(new LocalDiskStorage(mediaDir));
  });

  after(async () => {
    setMediaStorageForTests(null);
    await rm(mediaDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('sin producto ecommerce → 402 product_inactive', async () => {
    app = await buildTestApp();
    const { token } = await registerTenant(app, 'Sin Ecommerce');

    const res = await app.inject({
      method: 'GET',
      url: '/store',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 402, res.body);
    assert.equal(res.json<{ error: string }>().error, 'product_inactive');
  });

  it('crear/actualizar tienda y slug repetido entre tenants → 409', async () => {
    app = await buildTestApp();
    const a = await registerTenant(app, 'Tienda A');
    const b = await registerTenant(app, 'Tienda B');
    await enableEcommerce(a.tenantId);
    await enableEcommerce(b.tenantId);

    const slug = uniqueSlug('mi-tienda');
    const create = await app.inject({
      method: 'PUT',
      url: '/store',
      headers: { authorization: `Bearer ${a.token}` },
      payload: { name: 'Mi Tienda', slug, currency: 'ARS' },
    });
    assert.equal(create.statusCode, 200, create.body);
    const store = create.json<{ id: string; slug: string; status: string }>();
    assert.equal(store.slug, slug);
    assert.equal(store.status, 'draft');

    const update = await app.inject({
      method: 'PUT',
      url: '/store',
      headers: { authorization: `Bearer ${a.token}` },
      payload: { name: 'Mi Tienda Actualizada', slug, status: 'published' },
    });
    assert.equal(update.statusCode, 200, update.body);
    assert.equal(update.json<{ status: string; name: string }>().status, 'published');
    assert.equal(update.json<{ name: string }>().name, 'Mi Tienda Actualizada');

    const conflict = await app.inject({
      method: 'PUT',
      url: '/store',
      headers: { authorization: `Bearer ${b.token}` },
      payload: { name: 'Otra', slug },
    });
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.equal(conflict.json<{ error: string }>().error, 'slug_taken');
  });

  it('CRUD de categorías', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Cats Tenant');
    await enableEcommerce(tenantId);
    const auth = { authorization: `Bearer ${token}` };

    const created = await app.inject({
      method: 'POST',
      url: '/store/categories',
      headers: auth,
      payload: { name: 'Remeras' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const cat = created.json<{ id: string; name: string; position: number; productCount: number }>();
    assert.equal(cat.name, 'Remeras');
    assert.equal(cat.productCount, 0);

    const dup = await app.inject({
      method: 'POST',
      url: '/store/categories',
      headers: auth,
      payload: { name: 'Remeras' },
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json<{ error: string }>().error, 'category_exists');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/store/categories/${cat.id}`,
      headers: auth,
      payload: { name: 'Remeras Oversize', position: 5 },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json<{ name: string; position: number }>().name, 'Remeras Oversize');
    assert.equal(patched.json<{ position: number }>().position, 5);

    const listed = await app.inject({
      method: 'GET',
      url: '/store/categories',
      headers: auth,
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json<{ categories: unknown[] }>().categories.length, 1);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/store/categories/${cat.id}`,
      headers: auth,
    });
    assert.equal(deleted.statusCode, 204);
  });

  it('crear producto con 2 variantes, stock inicial, SKU duplicado y ajustes', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Prod Tenant');
    await enableEcommerce(tenantId);
    const auth = { authorization: `Bearer ${token}` };

    const created = await app.inject({
      method: 'POST',
      url: '/store/products',
      headers: auth,
      payload: {
        name: 'Zapatilla Runner',
        description: 'Liviana',
        status: 'active',
        variants: [
          { sku: `RUN-M-${Date.now()}`, price: 1999.9, stock: 5, attributes: { Talle: 'M' } },
          { sku: `RUN-L-${Date.now()}`, price: 2099.5, compareAtPrice: 2500, stock: 0 },
        ],
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const product = created.json<{
      id: string;
      slug: string;
      variants: Array<{ id: string; sku: string; price: number; stock: number }>;
    }>();
    assert.equal(typeof product.variants[0]!.price, 'number');
    assert.equal(product.variants[0]!.price, 1999.9);
    assert.equal(product.variants.length, 2);
    assert.equal(product.variants[0]!.stock, 5);
    assert.equal(product.variants[1]!.stock, 0);

    const movements = await app.inject({
      method: 'GET',
      url: `/store/stock-movements?productId=${product.id}`,
      headers: auth,
    });
    assert.equal(movements.statusCode, 200, movements.body);
    const movs = movements.json<{
      movements: Array<{ reason: string; delta: number; stockAfter: number }>;
    }>().movements;
    assert.equal(movs.length, 1);
    assert.equal(movs[0]!.reason, 'initial');
    assert.equal(movs[0]!.delta, 5);
    assert.equal(movs[0]!.stockAfter, 5);

    const skuTaken = await app.inject({
      method: 'POST',
      url: `/store/products/${product.id}/variants`,
      headers: auth,
      payload: { sku: product.variants[0]!.sku, price: 10 },
    });
    assert.equal(skuTaken.statusCode, 409, skuTaken.body);
    assert.equal(skuTaken.json<{ error: string }>().error, 'sku_taken');

    const variantId = product.variants[0]!.id;

    const negative = await app.inject({
      method: 'POST',
      url: `/store/variants/${variantId}/stock`,
      headers: auth,
      payload: { mode: 'add', quantity: -100 },
    });
    assert.equal(negative.statusCode, 400, negative.body);
    assert.equal(negative.json<{ error: string }>().error, 'negative_stock');

    const setStock = await app.inject({
      method: 'POST',
      url: `/store/variants/${variantId}/stock`,
      headers: auth,
      payload: { mode: 'set', quantity: 12, note: 'Inventario físico' },
    });
    assert.equal(setStock.statusCode, 200, setStock.body);
    const setBody = setStock.json<{
      variant: { stock: number };
      movement: { delta: number; stockAfter: number; reason: string };
    }>();
    assert.equal(setBody.variant.stock, 12);
    assert.equal(setBody.movement.delta, 7);
    assert.equal(setBody.movement.stockAfter, 12);
    assert.equal(setBody.movement.reason, 'manual_adjustment');

    const lastVariant = await app.inject({
      method: 'DELETE',
      url: `/store/variants/${product.variants[1]!.id}`,
      headers: auth,
    });
    assert.equal(lastVariant.statusCode, 204, lastVariant.body);

    const cannotDeleteLast = await app.inject({
      method: 'DELETE',
      url: `/store/variants/${variantId}`,
      headers: auth,
    });
    assert.equal(cannotDeleteLast.statusCode, 409, cannotDeleteLast.body);
    assert.equal(cannotDeleteLast.json<{ error: string }>().error, 'last_variant');
  });

  it('subir imagen PNG válida, servir /media sin token, y rechazar bytes falsos', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Img Tenant');
    await enableEcommerce(tenantId);
    const auth = { authorization: `Bearer ${token}` };

    const productRes = await app.inject({
      method: 'POST',
      url: '/store/products',
      headers: auth,
      payload: {
        name: 'Producto con foto',
        variants: [{ sku: `IMG-${Date.now()}`, price: 100, stock: 1 }],
      },
    });
    assert.equal(productRes.statusCode, 201, productRes.body);
    const productId = productRes.json<{ id: string }>().id;

    const upload = await app.inject({
      method: 'POST',
      url: `/store/products/${productId}/images`,
      headers: auth,
      payload: { contentType: 'image/png', dataBase64: PNG_1X1_BASE64 },
    });
    assert.equal(upload.statusCode, 201, upload.body);
    const image = upload.json<{ id: string; url: string; position: number }>();
    assert.ok(image.url.startsWith('/media/'));
    assert.equal(image.position, 0);

    const media = await app.inject({
      method: 'GET',
      url: image.url,
    });
    assert.equal(media.statusCode, 200, media.body);
    assert.equal(media.headers['content-type'], 'image/png');
    assert.equal(media.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.ok(Buffer.isBuffer(media.rawPayload) || typeof media.body === 'string');
    const bytes = Buffer.from(media.rawPayload);
    assert.equal(bytes[0], 0x89);
    assert.equal(bytes[1], 0x50);

    const fake = await app.inject({
      method: 'POST',
      url: `/store/products/${productId}/images`,
      headers: auth,
      payload: {
        contentType: 'image/png',
        dataBase64: Buffer.from('esto-no-es-png').toString('base64'),
      },
    });
    assert.equal(fake.statusCode, 400, fake.body);
    assert.equal(fake.json<{ error: string }>().error, 'invalid_image');
  });

  it('aislamiento: otro tenant recibe 404 en recursos ajenos', async () => {
    app = await buildTestApp();
    const owner = await registerTenant(app, 'Owner Store');
    const other = await registerTenant(app, 'Other Store');
    await enableEcommerce(owner.tenantId);
    await enableEcommerce(other.tenantId);
    const ownerAuth = { authorization: `Bearer ${owner.token}` };
    const otherAuth = { authorization: `Bearer ${other.token}` };

    const cat = await app.inject({
      method: 'POST',
      url: '/store/categories',
      headers: ownerAuth,
      payload: { name: 'Privada' },
    });
    assert.equal(cat.statusCode, 201, cat.body);
    const categoryId = cat.json<{ id: string }>().id;

    const productRes = await app.inject({
      method: 'POST',
      url: '/store/products',
      headers: ownerAuth,
      payload: {
        name: 'Secreto',
        categoryId,
        variants: [
          { sku: `SEC-A-${Date.now()}`, price: 50, stock: 2 },
          { sku: `SEC-B-${Date.now()}`, price: 60, stock: 1 },
        ],
      },
    });
    assert.equal(productRes.statusCode, 201, productRes.body);
    const product = productRes.json<{
      id: string;
      variants: Array<{ id: string }>;
    }>();
    const variantId = product.variants[0]!.id;

    const img = await app.inject({
      method: 'POST',
      url: `/store/products/${product.id}/images`,
      headers: ownerAuth,
      payload: { contentType: 'image/png', dataBase64: PNG_1X1_BASE64 },
    });
    assert.equal(img.statusCode, 201, img.body);
    const imageId = img.json<{ id: string }>().id;

    const server = app;
    assert.ok(server);

    async function expect404(
      method: 'GET' | 'PATCH' | 'DELETE',
      url: string,
      payload?: object,
    ): Promise<void> {
      const res = await server.inject({ method, url, headers: otherAuth, payload });
      assert.equal(res.statusCode, 404, `${method} ${url} → ${res.statusCode} ${res.body}`);
    }

    await expect404('GET', `/store/products/${product.id}`);
    await expect404('PATCH', `/store/products/${product.id}`, { name: 'Hack' });
    await expect404('DELETE', `/store/products/${product.id}`);
    await expect404('PATCH', `/store/variants/${variantId}`, { price: 1 });
    await expect404('DELETE', `/store/variants/${variantId}`);
    await expect404('DELETE', `/store/images/${imageId}`);
    await expect404('PATCH', `/store/categories/${categoryId}`, { name: 'Hack' });
    await expect404('DELETE', `/store/categories/${categoryId}`);
  });

  it('plan basico: el producto 101 responde 409 plan_limit', async () => {
    app = await buildTestApp();
    const { token, tenantId } = await registerTenant(app, 'Limit Basico');
    await enableEcommerce(tenantId, 'basico');
    const auth = { authorization: `Bearer ${token}` };
    const tag = uniqueSlug('lim');

    await prisma.catalogProduct.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        tenantId,
        name: `P${i}`,
        slug: `${tag}-${i}`,
        description: '',
        status: 'draft' as const,
      })),
    });

    const blocked = await app.inject({
      method: 'POST',
      url: '/store/products',
      headers: auth,
      payload: {
        name: 'Uno de más',
        variants: [{ sku: `${tag}-extra`, price: 10, stock: 0 }],
      },
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json<{ error: string }>().error, 'plan_limit');
  });
});
