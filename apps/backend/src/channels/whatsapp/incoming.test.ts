import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { identityFromChannel } from '../../lib/contact-identity';
import { contactIdFromChat, contentTypeOf, isPersonChat, readableBody } from './incoming';

describe('mensajes de WhatsApp', () => {
  it('solo acepta chats con una persona', () => {
    assert.equal(isPersonChat('5493511111111@c.us'), true);
    assert.equal(isPersonChat('198374650123456@lid'), true);
    for (const other of ['120363000000000000@g.us', 'status@broadcast', '1203@newsletter', undefined]) {
      assert.equal(isPersonChat(other), false);
    }
  });

  it('reconoce audios y archivos, y descarta avisos del sistema', () => {
    assert.equal(contentTypeOf({ from: 'x', type: 'ptt', body: '' }), 'audio');
    assert.equal(contentTypeOf({ from: 'x', type: 'image', body: '' }), 'image');
    assert.equal(contentTypeOf({ from: 'x', type: 'chat', body: 'hola' }), 'text');
    assert.equal(contentTypeOf({ from: 'x', type: 'e2e_notification', body: '' }), null);
    assert.equal(contentTypeOf({ from: 'x', type: 'call_log' }), null);
    assert.equal(readableBody({ from: 'x', type: 'location', body: '/9j/4AAQ' }, 'location'), '');
  });

  it('no confunde un id privado con un teléfono', () => {
    assert.equal(contactIdFromChat('5493511111111@c.us'), '5493511111111');
    assert.equal(contactIdFromChat('1983@lid', '5493511111111@c.us'), '5493511111111');
    assert.equal(contactIdFromChat('198374650123456@lid'), '198374650123456@lid');
    assert.deepEqual(identityFromChannel('whatsapp', '198374650123456@lid'), {});
    assert.deepEqual(identityFromChannel('whatsapp', '5493511111111'), { phone: '5493511111111' });
  });
});
