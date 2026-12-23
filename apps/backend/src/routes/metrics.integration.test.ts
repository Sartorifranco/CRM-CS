import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { TEST_PASSWORD } from '../test-support/passwords';

process.env.JWT_SECRET ??= 'test-secret-para-integration-tests';

const DAY_MS = 24 * 60 * 60 * 1000;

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
  return { token: body.token, tenantId: user.tenantId, userId: user.id };
}

interface Summary {
  days: number;
  conversations: {
    new: number;
    resolvedByAi: number;
    escalated: number;
    avgFirstResponseSeconds: number | null;
    teamResponseSeconds: number | null;
    waitingNow: number;
  };
  previous: { new: number; resolvedByAi: number; teamResponseSeconds: number | null; wonValue: number };
  byDay: Array<{
    date: string;
    total: number;
    byChannel: { whatsapp: number; email: number; webchat: number; telegram: number; mercadolibre: number };
  }>;
  pipeline: { openCount: number; openValue: number; wonCount: number; wonValue: number };
  tasks: { dueToday: number; overdue: number };
  appointments: { upcoming7Days: number };
}

async function summary(app: FastifyInstance, token: string, days?: number): Promise<Summary> {
  const res = await app.inject({
    method: 'GET',
    url: days === undefined ? '/metrics/summary' : `/metrics/summary?days=${days}`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<Summary>();
}

describe('métricas y estado de plataforma (integración)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('resume el período y no mezcla datos de otro tenant', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Metricas Propias');
    const other = await registerTenant(app, 'Metricas Ajenas');
    const now = new Date();
    // El día del negocio es el de Argentina (UTC-3), no el de UTC.
    const argentinaKey = (date: Date) =>
      new Date(date.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const todayKey = argentinaKey(now);
    const todayStart = new Date(`${todayKey}T03:00:00.000Z`);

    async function seedConversation(
      tenantId: string,
      type: 'whatsapp' | 'email' | 'webchat' | 'telegram',
      createdAt: Date,
      options?: { escalatedAt?: Date; human?: boolean },
    ) {
      const channel = await prisma.channel.create({
        data: { tenantId, type, status: 'connected', config: {} },
      });
      const contact = await prisma.contact.create({
        data: { tenantId, channelId: channel.id, externalId: unique('ext'), name: 'Cliente' },
      });
      const conversation = await prisma.conversation.create({
        data: {
          tenantId,
          channelId: channel.id,
          contactId: contact.id,
          status: options?.escalatedAt ? 'needs_human' : 'bot',
          createdAt,
          escalatedAt: options?.escalatedAt ?? null,
          escalationReason: options?.escalatedAt ? 'max_attempts' : null,
        },
      });
      const inboundAt = new Date(createdAt.getTime() - 90_000);
      await prisma.message.create({
        data: {
          conversationId: conversation.id,
          tenantId,
          direction: 'in',
          sender: 'contact',
          content: 'Hola',
          createdAt: inboundAt,
        },
      });
      if (!options?.escalatedAt) {
        await prisma.message.create({
          data: {
            conversationId: conversation.id,
            tenantId,
            direction: 'out',
            sender: 'bot',
            content: 'Te ayudo',
            createdAt,
          },
        });
      }
      if (options?.human) {
        await prisma.message.create({
          data: {
            conversationId: conversation.id,
            tenantId,
            direction: 'out',
            sender: 'human',
            content: 'Sigo yo',
            createdAt: new Date(createdAt.getTime() + 1_000),
          },
        });
      }
      return contact.id;
    }

    const contactId = await seedConversation(admin.tenantId, 'whatsapp', now);
    await seedConversation(admin.tenantId, 'email', now, { escalatedAt: now });
    await seedConversation(admin.tenantId, 'telegram', now, { human: true });
    const old = new Date(now.getTime() - 10 * DAY_MS);
    await seedConversation(admin.tenantId, 'webchat', old);

    await prisma.deal.create({
      data: { tenantId: admin.tenantId, contactId, title: 'Abierto', value: 25000, stage: 'new' },
    });
    await prisma.deal.create({
      data: {
        tenantId: admin.tenantId,
        contactId,
        title: 'Ganado',
        value: 80000,
        stage: 'won',
        closedAt: now,
      },
    });
    await prisma.deal.create({
      data: {
        tenantId: admin.tenantId,
        contactId,
        title: 'Ganado viejo',
        value: 5000,
        stage: 'won',
        closedAt: new Date(now.getTime() - 40 * DAY_MS),
      },
    });
    await prisma.followUpTask.create({
      data: {
        tenantId: admin.tenantId,
        title: 'Vencida',
        dueAt: new Date(todayStart.getTime() - 60_000),
        status: 'pending',
      },
    });
    await prisma.followUpTask.create({
      data: {
        tenantId: admin.tenantId,
        title: 'Hoy',
        dueAt: new Date(todayStart.getTime() + 60 * 60 * 1000),
        status: 'pending',
      },
    });
    await prisma.followUpTask.create({
      data: {
        tenantId: admin.tenantId,
        title: 'Ya hecha',
        dueAt: new Date(todayStart.getTime() - 60_000),
        status: 'done',
      },
    });
    await prisma.appointment.create({
      data: {
        tenantId: admin.tenantId,
        contactId,
        title: 'Mañana',
        scheduledAt: new Date(now.getTime() + DAY_MS),
        status: 'scheduled',
      },
    });
    await prisma.appointment.create({
      data: {
        tenantId: admin.tenantId,
        contactId,
        title: 'Dentro de ocho días',
        scheduledAt: new Date(now.getTime() + 8 * DAY_MS),
        status: 'scheduled',
      },
    });

    const otherContactChannel = await prisma.channel.create({
      data: { tenantId: other.tenantId, type: 'whatsapp', status: 'connected', config: {} },
    });
    const otherContact = await prisma.contact.create({
      data: {
        tenantId: other.tenantId,
        channelId: otherContactChannel.id,
        externalId: unique('otro'),
        name: 'Ajeno',
      },
    });
    await prisma.conversation.create({
      data: {
        tenantId: other.tenantId,
        channelId: otherContactChannel.id,
        contactId: otherContact.id,
        createdAt: now,
        escalatedAt: now,
        escalationReason: 'error_ia',
        status: 'needs_human',
      },
    });
    await prisma.deal.create({
      data: {
        tenantId: other.tenantId,
        contactId: otherContact.id,
        title: 'Ajeno ganado',
        value: 1_000_000,
        stage: 'won',
        closedAt: now,
      },
    });
    await prisma.followUpTask.create({
      data: {
        tenantId: other.tenantId,
        title: 'Ajena vencida',
        dueAt: new Date(todayStart.getTime() - 60_000),
        status: 'pending',
      },
    });

    const week = await summary(app, admin.token, 7);
    assert.equal(week.days, 7);
    assert.equal(week.conversations.new, 3);
    assert.equal(week.conversations.resolvedByAi, 1);
    assert.equal(week.conversations.escalated, 1);
    assert.equal(week.conversations.avgFirstResponseSeconds, 90);
    assert.equal(week.conversations.waitingNow, 1);
    assert.equal(week.conversations.teamResponseSeconds, null);
    // La de hace 10 días cae en los 7 días anteriores: es contra lo que se compara.
    assert.equal(week.previous.new, 1);
    assert.equal(week.previous.resolvedByAi, 1);
    assert.equal(week.byDay.length, 7);
    const today = week.byDay.find((day) => day.date === todayKey);
    assert.ok(today);
    assert.equal(today.total, 3);
    assert.deepEqual(today.byChannel, { whatsapp: 1, email: 1, webchat: 0, telegram: 1, mercadolibre: 0 });
    assert.ok(week.byDay.filter((day) => day.date !== todayKey).every((day) => day.total === 0));
    assert.equal(week.pipeline.openCount, 1);
    assert.equal(week.pipeline.openValue, 25000);
    assert.equal(week.pipeline.wonCount, 1);
    assert.equal(week.pipeline.wonValue, 80000);
    assert.equal(week.tasks.dueToday, 1);
    assert.equal(week.tasks.overdue, 1);
    assert.equal(week.appointments.upcoming7Days, 1);

    const month = await summary(app, admin.token, 30);
    assert.equal(month.conversations.new, 4);
    assert.equal(month.conversations.resolvedByAi, 2);
    const oldKey = argentinaKey(old);
    const oldDay = month.byDay.find((day) => day.date === oldKey);
    assert.equal(oldDay?.total, 1);
    assert.equal(oldDay?.byChannel.webchat, 1);

    const foreign = await summary(app, other.token, 7);
    assert.equal(foreign.conversations.new, 1);
    assert.equal(foreign.conversations.escalated, 1);
    assert.equal(foreign.conversations.resolvedByAi, 0);
    assert.equal(foreign.pipeline.wonValue, 1_000_000);
    assert.equal(foreign.pipeline.openCount, 0);
    assert.equal(foreign.tasks.overdue, 1);
    assert.equal(foreign.tasks.dueToday, 0);

    const defaults = await summary(app, admin.token);
    assert.equal(defaults.days, 7);
    assert.equal(defaults.conversations.new, week.conversations.new);
  });

  it('rechaza un período fuera de rango y exige sesión', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Metricas Rango');

    const tooWide = await app.inject({
      method: 'GET',
      url: '/metrics/summary?days=91',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(tooWide.statusCode, 400);

    const anonymous = await app.inject({ method: 'GET', url: '/metrics/summary' });
    assert.equal(anonymous.statusCode, 401);
  });

  it('informa si la IA está configurada sin devolver la clave', async () => {
    app = await buildTestApp();
    const admin = await registerTenant(app, 'Estado Plataforma');
    const previous = process.env.ANTHROPIC_API_KEY;

    try {
      delete process.env.ANTHROPIC_API_KEY;
      const missing = await app.inject({
        method: 'GET',
        url: '/platform/status',
        headers: { authorization: `Bearer ${admin.token}` },
      });
      assert.equal(missing.statusCode, 200, missing.body);
      assert.deepEqual(missing.json(), { aiConfigured: false, aiProvider: 'anthropic' });

      process.env.ANTHROPIC_API_KEY = '   ';
      const blank = await app.inject({
        method: 'GET',
        url: '/platform/status',
        headers: { authorization: `Bearer ${admin.token}` },
      });
      assert.deepEqual(blank.json(), { aiConfigured: false, aiProvider: 'anthropic' });

      process.env.ANTHROPIC_API_KEY = 'sk-test-no-mostrar';
      const ready = await app.inject({
        method: 'GET',
        url: '/platform/status',
        headers: { authorization: `Bearer ${admin.token}` },
      });
      assert.equal(ready.statusCode, 200, ready.body);
      assert.deepEqual(ready.json(), { aiConfigured: true, aiProvider: 'anthropic' });
      assert.equal(ready.body.includes('sk-test-no-mostrar'), false);

      const anonymous = await app.inject({ method: 'GET', url: '/platform/status' });
      assert.equal(anonymous.statusCode, 401);
    } finally {
      if (previous === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = previous;
      }
    }
  });
});
