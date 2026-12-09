import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decideMediaReply } from './media-reply';

const audio = { sender: 'contact' as const, content: '', contentType: 'audio' };
const text = (content: string) => ({ sender: 'contact' as const, content, contentType: 'text' });
const bot = { sender: 'bot' as const, content: 'ok', contentType: 'text' };

describe('archivos sin texto', () => {
  it('pide por escrito el primer audio, respetando el trato', () => {
    const first = decideMediaReply([audio], 'vos');
    assert.ok(first && 'reply' in first && first.reply.includes('podés'));
    const formal = decideMediaReply([audio], 'usted');
    assert.ok(formal && 'reply' in formal && formal.reply.includes('puede'));
  });

  it('si insiste con audios, pasa a una persona', () => {
    const second = decideMediaReply([audio, bot, audio], 'vos');
    assert.ok(second && 'escalate' in second);
    assert.equal(second.reason, 'archivo_recibido:audio');
  });

  it('una imagen sola pasa a una persona; con epígrafe contesta la IA', () => {
    const image = decideMediaReply([{ sender: 'contact', content: '', contentType: 'image' }], null);
    assert.ok(image && 'escalate' in image);
    assert.equal(decideMediaReply([{ sender: 'contact', content: '¿tienen este?', contentType: 'image' }], null), null);
  });

  it('con texto pendiente contesta el texto, y no toca chats normales', () => {
    assert.equal(decideMediaReply([audio, text('quería saber el horario')], 'vos'), null);
    assert.equal(decideMediaReply([text('hola')], 'vos'), null);
    assert.equal(decideMediaReply([audio, bot, text('hola')], 'vos'), null);
    assert.equal(decideMediaReply([], 'vos'), null);
  });
});
