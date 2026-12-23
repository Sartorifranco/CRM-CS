import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET!, logger: false });
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = `${companyName.replace(/\s+/g, '').toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { companyName, name: 'Admin', email, password: TEST_PASSWORD, acceptedTerms: true },
  });
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { token: res.json<{ token: string }>().token, tenantId: user.tenantId, userId: user.id };
}

async function createContact(tenantId: string, name: string) {
  return prisma.contact.create({ data: { tenantId, name, phone: '3515550000' }, select: { id: true } });
}

interface QuoteJson {
  id: string;
  number: number;
  status: string;
  displayStatus: string;
  total: number;
  subtotal: number;
  publicToken: string;
  deal: { id: string; stage: string };
  conversationId: string | null;
}

describe('presupuestos (integración)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('del borrador a aceptado: numera, calcula, mueve la oportunidad y agenda el seguimiento', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Casa Presupuestos');
    const auth = { authorization: `Bearer ${admin.token}` };
    const contact = await createContact(admin.tenantId, 'Marta Gómez');

    const created = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: auth,
      payload: {
        contactId: contact.id,
        items: [
          { description: 'Cerámico 45x45', quantity: 22.5, unitPrice: 1_200_000 },
          { description: 'Pegamento', quantity: 6, unitPrice: 850_000 },
        ],
        discountPercent: 5,
        notes: 'Pago: transferencia. Entrega en 48 h.',
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const draft = created.json<QuoteJson>();
    assert.equal(draft.number, 1);
    assert.equal(draft.subtotal, 27_000_000 + 5_100_000);
    assert.equal(draft.total, 32_100_000 - 1_605_000);
    assert.equal(draft.deal.stage, 'qualifying', 'crea la oportunidad para el cliente');
    assert.equal(draft.conversationId, null, 'sin conversación no hay por dónde mandarlo');

    // El link público no muestra borradores.
    const hidden = await app.inject({ method: 'GET', url: `/public/quotes/${draft.publicToken}` });
    assert.equal(hidden.statusCode, 404);

    const edited = await app.inject({
      method: 'PATCH',
      url: `/quotes/${draft.id}`,
      headers: auth,
      payload: { discountPercent: 0 },
    });
    assert.equal(edited.json<QuoteJson>().total, 32_100_000);

    const second = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: auth,
      payload: { contactId: contact.id, items: [{ description: 'Flete', quantity: 1, unitPrice: 2_000_000 }] },
    });
    const secondJson = second.json<QuoteJson>();
    assert.equal(secondJson.number, 2);
    assert.equal(secondJson.deal.id, draft.deal.id, 'reusa la oportunidad abierta del cliente');

    const sent = await app.inject({
      method: 'POST',
      url: `/quotes/${draft.id}/sent`,
      headers: auth,
      payload: { via: 'chat' },
    });
    assert.equal(sent.statusCode, 200, sent.body);
    const deal = await prisma.deal.findUniqueOrThrow({ where: { id: draft.deal.id } });
    assert.equal(deal.stage, 'proposal');
    assert.equal(Number(deal.value), 32_100_000);
    const followUps = await prisma.followUpTask.findMany({ where: { dealId: deal.id } });
    assert.equal(followUps.length, 1);
    assert.equal(followUps[0]!.title, 'Seguimiento del presupuesto N.º 1');

    const locked = await app.inject({
      method: 'PATCH',
      url: `/quotes/${draft.id}`,
      headers: auth,
      payload: { notes: 'otra cosa' },
    });
    assert.equal(locked.statusCode, 409);

    const summary = await app.inject({ method: 'GET', url: '/quotes/summary', headers: auth });
    assert.equal(summary.statusCode, 200, summary.body);
    assert.equal(summary.json<{ open: { count: number } }>().open.count, 1);

    // El cliente lo ve y lo acepta desde el link.
    const page = await app.inject({ method: 'GET', url: `/public/quotes/${draft.publicToken}` });
    assert.equal(page.statusCode, 200, page.body);
    const pageJson = page.json<{ business: { name: string }; contactName: string; total: number }>();
    assert.equal(pageJson.business.name, 'Casa Presupuestos');
    assert.equal(pageJson.contactName, 'Marta Gómez');
    assert.doesNotMatch(page.body, /tenantId|publicToken/);

    const accept = await app.inject({ method: 'POST', url: `/public/quotes/${draft.publicToken}/accept` });
    assert.equal(accept.statusCode, 200, accept.body);
    const won = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    assert.equal(won.stage, 'won');
    assert.ok(won.closedAt);
    const task = await prisma.followUpTask.findFirstOrThrow({ where: { dealId: deal.id } });
    assert.equal(task.status, 'done', 'el seguimiento se cierra solo');

    const notifications = await app.inject({ method: 'GET', url: '/notifications', headers: auth });
    assert.match(notifications.body, /Presupuesto aceptado/);

    const list = await app.inject({ method: 'GET', url: '/quotes?status=accepted', headers: auth });
    assert.deepEqual(list.json<QuoteJson[]>().map((quote) => quote.number), [1]);
  });

  it('vencido, rechazo, duplicado y aislamiento entre empresas', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Casa Vencidos');
    const other = await registerTenant(app, 'Otra Empresa');
    const auth = { authorization: `Bearer ${admin.token}` };
    const contact = await createContact(admin.tenantId, 'Juan');

    const created = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: auth,
      payload: { contactId: contact.id, items: [{ description: 'Puerta', quantity: 1, unitPrice: 15_000_000 }] },
    });
    const quote = created.json<QuoteJson>();
    await app.inject({ method: 'POST', url: `/quotes/${quote.id}/sent`, headers: auth, payload: { via: 'link', followUpDays: 0 } });
    assert.equal(await prisma.followUpTask.count({ where: { tenantId: admin.tenantId } }), 0);

    await prisma.quote.update({ where: { id: quote.id }, data: { validUntil: new Date(Date.now() - 1000) } });
    const expired = await app.inject({ method: 'GET', url: '/quotes?status=expired', headers: auth });
    assert.equal(expired.json<QuoteJson[]>()[0]?.displayStatus, 'expired');
    const lateAccept = await app.inject({ method: 'POST', url: `/public/quotes/${quote.publicToken}/accept` });
    assert.equal(lateAccept.statusCode, 409);

    const rejected = await app.inject({
      method: 'POST',
      url: `/quotes/${quote.id}/reject`,
      headers: auth,
      payload: { reason: 'Le pareció caro' },
    });
    assert.equal(rejected.json<QuoteJson>().status, 'rejected');

    // Una obra grande: más de $21 millones (no entra en un entero de 32 bits en centavos).
    const big = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: auth,
      payload: { contactId: contact.id, items: [{ description: 'Obra completa', quantity: 1, unitPrice: 3_500_000_000 }] },
    });
    assert.equal(big.statusCode, 201, big.body);
    assert.equal(big.json<QuoteJson>().total, 3_500_000_000);
    const bigSent = await app.inject({
      method: 'POST',
      url: `/quotes/${big.json<QuoteJson>().id}/sent`,
      headers: auth,
      payload: { via: 'link', followUpDays: 0 },
    });
    assert.equal(bigSent.statusCode, 200, bigSent.body);
    const dealsRes = await app.inject({ method: 'GET', url: '/deals', headers: auth });
    assert.ok(dealsRes.json<Array<{ value: number }>>().some((row) => row.value === 3_500_000_000));
    await prisma.quote.delete({ where: { id: big.json<QuoteJson>().id } });

    const copy = await app.inject({ method: 'POST', url: `/quotes/${quote.id}/duplicate`, headers: auth });
    assert.equal(copy.statusCode, 201);
    assert.equal(copy.json<QuoteJson>().status, 'draft');
    assert.equal(copy.json<QuoteJson>().number, 2);

    const foreign = await app.inject({
      method: 'GET',
      url: `/quotes/${quote.id}`,
      headers: { authorization: `Bearer ${other.token}` },
    });
    assert.equal(foreign.statusCode, 404);
    const foreignCreate = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: { authorization: `Bearer ${other.token}` },
      payload: { contactId: contact.id, items: [] },
    });
    assert.equal(foreignCreate.statusCode, 404);
    const otherFirst = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: { authorization: `Bearer ${other.token}` },
      payload: { contactId: (await createContact(other.tenantId, 'Ana')).id },
    });
    assert.equal(otherFirst.json<QuoteJson>().number, 1, 'cada empresa numera desde 1');
  });
});
