import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EscalationContext } from './escalation-notifier';

process.env.DATABASE_URL ??= 'postgresql://user:password@127.0.0.1:5432/crm?schema=public';

function context(overrides: Partial<EscalationContext> = {}): EscalationContext {
  return {
    tenantId: 'tenant-1',
    channelType: 'whatsapp',
    contactName: 'Ada',
    contactExternalId: '5491111111111',
    recipientEmails: ['admin@example.com', 'agente@example.com'],
    ...overrides,
  };
}

async function loadNotifyEscalation() {
  const module = await import('./escalation-notifier');
  return module.notifyEscalation;
}

describe('notifyEscalation', () => {
  it('manda un mail a cada usuario del tenant con el motivo de la escalada', async () => {
    const notifyEscalation = await loadNotifyEscalation();
    const sent: Array<{ to: string; subject: string; text: string }> = [];

    await notifyEscalation('conv-1', 'max_attempts', {
      loadContext: async () => context(),
      sendMail: async (mail) => {
        sent.push(mail);
      },
    });

    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((mail) => mail.to).sort(), ['admin@example.com', 'agente@example.com']);
    assert.ok(sent[0].subject.includes('Ada'));
    assert.ok(sent[0].text.includes('max_attempts'));
  });

  it('no manda nada si la conversación no existe', async () => {
    const notifyEscalation = await loadNotifyEscalation();
    let called = false;

    await notifyEscalation('conv-inexistente', 'max_attempts', {
      loadContext: async () => null,
      sendMail: async () => {
        called = true;
      },
    });

    assert.equal(called, false);
  });

  it('no manda nada si el tenant no tiene usuarios', async () => {
    const notifyEscalation = await loadNotifyEscalation();
    let called = false;

    await notifyEscalation('conv-sin-usuarios', 'max_attempts', {
      loadContext: async () => context({ recipientEmails: [] }),
      sendMail: async () => {
        called = true;
      },
    });

    assert.equal(called, false);
  });

  it('si falla el envío a un usuario, igual intenta con el resto', async () => {
    const notifyEscalation = await loadNotifyEscalation();
    const delivered: string[] = [];

    await notifyEscalation('conv-1', 'palabra_clave:humano', {
      loadContext: async () => context(),
      sendMail: async (mail) => {
        if (mail.to === 'admin@example.com') {
          throw new Error('SMTP caído');
        }
        delivered.push(mail.to);
      },
    });

    assert.deepEqual(delivered, ['agente@example.com']);
  });
});
