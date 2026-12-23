import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { getCampaignQueue } from '../queues/campaign';
import { processCampaignSend } from '../workers/campaign.worker';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

after(async () => {
  await getCampaignQueue().close();
});

async function buildTestApp(): Promise<FastifyInstance> {
  const { buildApp } = await import('../app');
  return buildApp({ jwtSecret: process.env.JWT_SECRET!, logger: false });
}

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function registerTenant(app: FastifyInstance, companyName: string) {
  const email = `${unique(companyName.replace(/\s+/g, '').toLowerCase())}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { companyName, name: 'Admin', email, password: TEST_PASSWORD, acceptedTerms: true },
  });
  assert.equal(res.statusCode, 201, `register falló: ${res.body}`);
  const body = res.json<{ token: string }>();
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { token: body.token, email, tenantId: user.tenantId, companyName };
}

function auth(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}

interface CampaignSummary {
  id: string;
  name: string;
  subject: string;
  status: string;
  counts: { pending: number; sent: number; failed: number; unsubscribed: number };
}

interface CampaignRecipientView {
  id: string;
  email: string;
  name: string | null;
  status: string;
  error: string | null;
  unsubscribeToken?: string;
}

interface CampaignDetail extends CampaignSummary {
  bodyTemplate: string;
  recipients: CampaignRecipientView[];
}

async function createCampaign(app: FastifyInstance, token: string, name = 'Prospección'): Promise<CampaignSummary> {
  const res = await app.inject({
    method: 'POST',
    url: '/campaigns',
    headers: auth(token),
    payload: {
      name,
      subject: 'Hola',
      bodyTemplate: 'Hola {{name}}, te escribo por tu negocio.',
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<CampaignSummary>();
}

describe('campañas de email (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('agrega destinatarios desde contactos con email', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Campañas From Contacts');
    const campaign = await createCampaign(app, admin.token);

    const withEmail = await prisma.contact.create({
      data: {
        tenantId: admin.tenantId,
        name: 'Con Mail',
        email: 'desde-contacto@example.com',
      },
    });
    await prisma.contact.create({
      data: {
        tenantId: admin.tenantId,
        name: 'Solo Tel',
        phone: '5491112345678',
      },
    });

    const added = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients/from-contacts`,
      headers: auth(admin.token),
      payload: { contactIds: [withEmail.id] },
    });
    assert.equal(added.statusCode, 200, added.body);
    assert.deepEqual(added.json(), { added: 1, skipped: 0 });

    const again = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients/from-contacts`,
      headers: auth(admin.token),
      payload: { contactIds: [withEmail.id] },
    });
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json(), { added: 0, skipped: 1 });
  });

  it('crea una campaña y no duplica el mismo email', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Campañas Dedupe');
    const campaign = await createCampaign(app, admin.token);

    const first = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients`,
      headers: auth(admin.token),
      payload: {
        recipients: [
          { email: 'Ada@Example.com', name: 'Ada' },
          { email: 'ada@example.com', name: 'Otra' },
          { email: 'no-es-un-email', name: 'Invalido' },
        ],
      },
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), { added: 1, ignored: 2 });

    const second = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients`,
      headers: auth(admin.token),
      payload: { recipients: [{ email: 'ada@example.com', name: 'Ada de nuevo' }] },
    });
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual(second.json(), { added: 0, ignored: 1 });

    const detail = await app.inject({
      method: 'GET',
      url: `/campaigns/${campaign.id}`,
      headers: auth(admin.token),
    });
    assert.equal(detail.statusCode, 200, detail.body);
    const body = detail.json<CampaignDetail>();
    assert.equal(body.recipients.length, 1);
    assert.equal(body.recipients[0].email, 'ada@example.com');
    assert.equal(body.recipients[0].name, 'Ada');
    assert.equal(body.counts.pending, 1);
    assert.equal(body.recipients[0].unsubscribeToken, undefined);
  });

  it('no agrega un destinatario que ya está en la lista de supresión', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Campañas Supresion');
    const campaign = await createCampaign(app, admin.token);
    await prisma.emailSuppression.create({
      data: { tenantId: admin.tenantId, email: 'baja@example.com' },
    });

    const added = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients`,
      headers: auth(admin.token),
      payload: {
        recipients: [
          { email: 'baja@example.com', name: 'Ya se dio de baja' },
          { email: 'nuevo@example.com', name: 'Nuevo' },
        ],
      },
    });
    assert.equal(added.statusCode, 200, added.body);
    assert.deepEqual(added.json(), { added: 1, ignored: 1 });

    const stored = await prisma.campaignRecipient.findMany({
      where: { campaignId: campaign.id, tenantId: admin.tenantId },
    });
    assert.deepEqual(
      stored.map((row) => row.email),
      ['nuevo@example.com'],
    );
  });

  it('no envía ni encola si el canal de Email no está conectado', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Campañas Sin Canal');
    const campaign = await createCampaign(app, admin.token);
    const added = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients`,
      headers: auth(admin.token),
      payload: { recipients: [{ email: 'destino@example.com', name: 'Destino' }] },
    });
    assert.equal(added.statusCode, 200, added.body);

    const sent = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/send`,
      headers: auth(admin.token),
    });
    assert.equal(sent.statusCode, 409, sent.body);
    assert.equal(sent.json<{ error: string }>().error, 'email_not_connected');
    assert.match(sent.json<{ message: string }>().message, /no está conectado/i);

    const stored = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    assert.equal(stored.status, 'draft');
    const job = await getCampaignQueue().getJob(`campaign-send-${campaign.id}`);
    assert.equal(job, undefined);
  });

  it('la baja por token marca al destinatario y lo agrega a la supresión', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Empresa Secreta XYZ');
    const campaign = await createCampaign(app, admin.token);
    const added = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients`,
      headers: auth(admin.token),
      payload: { recipients: [{ email: 'baja-token@example.com', name: 'Lia' }] },
    });
    assert.equal(added.statusCode, 200, added.body);

    const recipient = await prisma.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campaign.id, email: 'baja-token@example.com' },
    });

    const page = await app.inject({
      method: 'GET',
      url: `/unsubscribe/${recipient.unsubscribeToken}`,
    });
    assert.equal(page.statusCode, 200, page.body);
    assert.match(String(page.headers['content-type']), /text\/html/);
    assert.match(page.body, /Listo/);
    assert.match(page.body, /No vas a recibir más emails de esta empresa/);
    assert.equal(page.body.includes(admin.companyName), false);
    assert.equal(page.body.includes(recipient.unsubscribeToken), false);

    const updated = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } });
    assert.equal(updated.status, 'unsubscribed');
    const suppression = await prisma.emailSuppression.findUnique({
      where: { tenantId_email: { tenantId: admin.tenantId, email: 'baja-token@example.com' } },
    });
    assert.ok(suppression);

    const missing = await app.inject({
      method: 'GET',
      url: '/unsubscribe/token-que-no-existe',
    });
    assert.equal(missing.statusCode, 200, missing.body);
    assert.match(missing.body, /Listo/);
    assert.equal(missing.body.toLowerCase().includes('prisma'), false);
  });

  it('no deja ver ni escribir una campaña de otro tenant', async () => {
    app = await buildTestApp();
    const owner = await registerTenant(app, 'Campañas Dueno');
    const other = await registerTenant(app, 'Campañas Ajeno');
    const campaign = await createCampaign(app, owner.token);
    const added = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients`,
      headers: auth(owner.token),
      payload: { recipients: [{ email: 'propio@example.com' }] },
    });
    assert.equal(added.statusCode, 200, added.body);
    const recipient = await prisma.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campaign.id },
    });

    const list = await app.inject({
      method: 'GET',
      url: '/campaigns',
      headers: auth(other.token),
    });
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(
      list.json<CampaignSummary[]>().some((item) => item.id === campaign.id),
      false,
    );

    const detail = await app.inject({
      method: 'GET',
      url: `/campaigns/${campaign.id}`,
      headers: auth(other.token),
    });
    assert.equal(detail.statusCode, 404);

    const foreignAdd = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/recipients`,
      headers: auth(other.token),
      payload: { recipients: [{ email: 'intruso@example.com' }] },
    });
    assert.equal(foreignAdd.statusCode, 404);

    const foreignDelete = await app.inject({
      method: 'DELETE',
      url: `/campaigns/${campaign.id}/recipients/${recipient.id}`,
      headers: auth(other.token),
    });
    assert.equal(foreignDelete.statusCode, 404);

    const foreignSend = await app.inject({
      method: 'POST',
      url: `/campaigns/${campaign.id}/send`,
      headers: auth(other.token),
    });
    assert.equal(foreignSend.statusCode, 404);

    const stillThere = await prisma.campaignRecipient.count({
      where: { campaignId: campaign.id, email: 'intruso@example.com' },
    });
    assert.equal(stillThere, 0);
  });
});

describe('envío de campaña (worker)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function sendingCampaign(companyName: string, bodyTemplate = 'Hola {{name}}, te escribo.') {
    app = await buildTestApp();
    const admin = await registerTenant(app, companyName);
    const campaign = await prisma.campaign.create({
      data: {
        tenantId: admin.tenantId,
        name: 'Saliente',
        subject: 'Una propuesta',
        bodyTemplate,
        status: 'sending',
      },
    });
    return { admin, campaign };
  }

  it('personaliza, agrega la baja y pausa entre envíos', async () => {
    const { admin, campaign } = await sendingCampaign('Worker Envio');
    await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, tenantId: admin.tenantId, email: 'ada@example.com', name: 'Ada' },
    });
    await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, tenantId: admin.tenantId, email: 'sin-nombre@example.com' },
    });

    const sent: Array<{ to: string; content: string; subject?: string }> = [];
    const pauses: number[] = [];
    const previousUrl = process.env.PUBLIC_APP_URL;
    process.env.PUBLIC_APP_URL = 'http://app.test';
    try {
      await processCampaignSend(
        { tenantId: admin.tenantId, campaignId: campaign.id },
        {
          sendMessage: async (_tenantId, to, content, subject) => {
            sent.push({ to, content, subject });
          },
          sleep: async (ms) => {
            pauses.push(ms);
          },
        },
      );
    } finally {
      if (previousUrl === undefined) {
        delete process.env.PUBLIC_APP_URL;
      } else {
        process.env.PUBLIC_APP_URL = previousUrl;
      }
    }

    assert.deepEqual(
      sent.map((mail) => mail.to),
      ['ada@example.com', 'sin-nombre@example.com'],
    );
    assert.deepEqual(pauses, [2000]);
    assert.equal(sent[0].subject, 'Una propuesta');
    assert.match(sent[0].content, /Hola Ada, te escribo\./);
    assert.equal(sent[0].content.includes('{{name}}'), false);
    const ada = await prisma.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campaign.id, email: 'ada@example.com' },
    });
    assert.match(sent[0].content, new RegExp(`http://app\\.test/unsubscribe/${ada.unsubscribeToken}`));
    assert.match(sent[1].content, /Hola sin-nombre@example.com, te escribo\./);
    assert.equal(ada.status, 'sent');
    assert.ok(ada.sentAt);
    const finished = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    assert.equal(finished.status, 'completed');
  });

  it('si un destinatario falla, sigue con el resto', async () => {
    const { admin, campaign } = await sendingCampaign('Worker Fallo');
    await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, tenantId: admin.tenantId, email: 'ada@example.com', name: 'Ada' },
    });
    await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, tenantId: admin.tenantId, email: 'bien@example.com', name: 'Bien' },
    });

    await processCampaignSend(
      { tenantId: admin.tenantId, campaignId: campaign.id },
      {
        sendMessage: async (_tenantId, to) => {
          if (to === 'ada@example.com') {
            throw new Error('SMTP rechazó el destinatario');
          }
        },
        sleep: async () => undefined,
      },
    );

    const ada = await prisma.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campaign.id, email: 'ada@example.com' },
    });
    const ok = await prisma.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campaign.id, email: 'bien@example.com' },
    });
    assert.equal(ada.status, 'failed');
    assert.equal(ada.error, 'SMTP rechazó el destinatario');
    assert.equal(ok.status, 'sent');
    const finished = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    assert.equal(finished.status, 'completed');
  });

  it('no manda nada a un email que entró en supresión mientras la campaña estaba en cola', async () => {
    const { admin, campaign } = await sendingCampaign('Worker Supresion');
    await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'connected', config: {} },
    });
    await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, tenantId: admin.tenantId, email: 'baja@example.com', name: 'Baja' },
    });
    await prisma.emailSuppression.create({
      data: { tenantId: admin.tenantId, email: 'baja@example.com' },
    });

    let calls = 0;
    await processCampaignSend(
      { tenantId: admin.tenantId, campaignId: campaign.id },
      {
        sendMessage: async () => {
          calls += 1;
        },
        sleep: async () => undefined,
      },
    );

    assert.equal(calls, 0);
    const recipient = await prisma.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campaign.id },
    });
    assert.equal(recipient.status, 'unsubscribed');
    const finished = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    assert.equal(finished.status, 'completed');
  });

  it('si el canal se desconectó, marca pendientes como fallidos y no envía', async () => {
    const { admin, campaign } = await sendingCampaign('Worker Desconectado');
    await prisma.channel.create({
      data: { tenantId: admin.tenantId, type: 'email', status: 'disconnected', config: {} },
    });
    await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, tenantId: admin.tenantId, email: 'uno@example.com', name: 'Uno' },
    });
    await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, tenantId: admin.tenantId, email: 'dos@example.com', name: 'Dos' },
    });

    let calls = 0;
    await processCampaignSend(
      { tenantId: admin.tenantId, campaignId: campaign.id },
      {
        sendMessage: async () => {
          calls += 1;
        },
        sleep: async () => undefined,
      },
    );

    assert.equal(calls, 0);
    const recipients = await prisma.campaignRecipient.findMany({
      where: { campaignId: campaign.id },
      orderBy: { email: 'asc' },
    });
    assert.deepEqual(
      recipients.map((row) => row.status),
      ['failed', 'failed'],
    );
    assert.deepEqual(
      recipients.map((row) => row.error),
      ['canal_desconectado', 'canal_desconectado'],
    );
    const finished = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    assert.equal(finished.status, 'completed');
  });
});
