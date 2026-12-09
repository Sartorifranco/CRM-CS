import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type { IncomingMessage } from '../types';
import { WhatsAppAdapter } from './WhatsAppAdapter';

class FakeClient extends EventEmitter {
  sent: Array<[string, string]> = [];
  async sendMessage(to: string, body: string) {
    this.sent.push([to, body]);
    // WhatsApp avisa del mensaje propio antes de que termine el envío.
    this.emit('message_create', ownMessage('kora-1', to, body));
    return { id: { _serialized: 'kora-1' } };
  }
  async destroy() {}
}

const base = {
  isStatus: false,
  timestamp: 1_765_000_000,
  type: 'chat',
  getContact: async () => ({ pushname: 'Ana' }),
};

function ownMessage(id: string, to: string, body: string) {
  return { ...base, fromMe: true, from: 'yo@c.us', to, body, id: { _serialized: id } };
}

function incoming(id: string, from: string, body: string, extra: object = {}) {
  return { ...base, fromMe: false, from, body, id: { _serialized: id }, ...extra };
}

/** Un adapter con la sesión ya conectada, sin Chromium ni base de datos. */
function connected() {
  const adapter = new WhatsAppAdapter();
  const client = new FakeClient();
  const internals = adapter as unknown as {
    clients: Map<string, unknown>;
    tenants: Map<string, string>;
    statuses: Map<string, string>;
    bindClient(client: unknown, channelId: string): void;
  };
  internals.clients.set('c1', client);
  internals.tenants.set('c1', 't1');
  internals.statuses.set('c1', 'connected');
  internals.bindClient(client, 'c1');
  const received: IncomingMessage[] = [];
  const own: IncomingMessage[] = [];
  adapter.onMessageReceived(async (message) => void received.push(message));
  adapter.onOwnMessage(async (message) => void own.push(message));
  return { adapter, client, received, own };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('WhatsAppAdapter', () => {
  it('ignora grupos, guarda el nombre y marca los audios', async () => {
    const { client, received } = connected();
    client.emit('message', incoming('g', '1203@g.us', '¿quién trae el asado?', { author: '549351@c.us' }));
    client.emit('message', incoming('a', '5493512222222@c.us', '', { type: 'ptt' }));
    await wait(20);
    assert.equal(received.length, 1);
    assert.equal(received[0]?.externalContactId, '5493512222222');
    assert.equal(received[0]?.contactName, 'Ana');
    assert.equal(received[0]?.contentType, 'audio');
  });

  it('contesta al id privado tal cual cuando no hay teléfono', async () => {
    const { adapter, client, received } = connected();
    client.emit('message', incoming('l', '198374650123456@lid', 'precio?'));
    await wait(20);
    await adapter.sendMessage('t1', received[0]!.externalContactId, 'Hola');
    assert.equal(client.sent[0]?.[0], '198374650123456@lid');
  });

  it('distingue lo que manda Kora de lo que escribe el dueño en el teléfono', async () => {
    const { adapter, client, own } = connected();
    await adapter.sendMessage('t1', '5493512222222', 'Respuesta de la IA');
    client.emit('message_create', ownMessage('tel-1', '5493512222222@c.us', 'Hola, soy Franco'));
    client.emit('message_create', ownMessage('tel-2', '1203@g.us', 'mensaje a un grupo'));
    await wait(3_200);
    assert.deepEqual(own.map((message) => message.content), ['Hola, soy Franco']);
  });

  it('cada número contesta por su propia sesión', async () => {
    const { adapter, client, received } = connected();
    const second = new FakeClient();
    const internals = adapter as unknown as {
      clients: Map<string, unknown>;
      tenants: Map<string, string>;
      statuses: Map<string, string>;
      bindClient(client: unknown, channelId: string): void;
    };
    internals.clients.set('c2', second);
    internals.tenants.set('c2', 't1');
    internals.statuses.set('c2', 'connected');
    internals.bindClient(second, 'c2');

    second.emit('message', incoming('m2', '5493513333333@c.us', 'hola administración'));
    await wait(20);
    assert.equal(received[0]?.channelId, 'c2');
    assert.equal(received[0]?.tenantId, 't1');

    await adapter.sendFromChannel('c2', '5493513333333', 'Te respondo desde administración');
    assert.equal(client.sent.length, 0);
    assert.equal(second.sent[0]?.[1], 'Te respondo desde administración');

    internals.statuses.set('c1', 'error');
    assert.equal(await adapter.getStatus('t1'), 'connected');
    assert.equal(await adapter.getChannelStatus('c1'), 'error');
    await assert.rejects(adapter.sendFromChannel('c1', '5493513333333', 'x'));
  });

  it('al apagar el proceso no marca el canal como desconectado', async () => {
    const { adapter } = connected();
    const statuses: string[] = [];
    (adapter as unknown as { writeStatus: (t: string, s: string) => Promise<void> }).writeStatus =
      async (_tenantId, status) => void statuses.push(status);
    await adapter.shutdown();
    assert.deepEqual(statuses, []);
  });
});
