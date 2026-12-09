/** Qué hacer cuando el último mensaje del cliente es un archivo sin texto. */

const LABELS: Record<string, string> = {
  audio: '[mandó un audio]',
  image: '[mandó una imagen]',
  video: '[mandó un video]',
  document: '[mandó un archivo]',
  sticker: '[mandó un sticker]',
  location: '[mandó una ubicación]',
  contact: '[mandó un contacto]',
};

export function mediaTranscriptLabel(contentType: string | undefined): string {
  return contentType ? (LABELS[contentType] ?? '') : '';
}

interface HistoryMessage {
  sender: 'bot' | 'human' | 'contact';
  content: string;
  contentType?: string;
}

type Trato = 'vos' | 'tu' | 'usted' | null;

export type MediaDecision =
  | { reply: string }
  | { escalate: true; reason: string; handoffMessage: string };

function isBareMedia(message: HistoryMessage, contentType?: string): boolean {
  return (
    message.sender === 'contact' &&
    Boolean(mediaTranscriptLabel(message.contentType)) &&
    (contentType === undefined || message.contentType === contentType) &&
    message.content.trim() === ''
  );
}

/**
 * - Audio: la primera vez se pide por escrito; si insiste, pasa a una persona.
 * - Imagen, video, archivo, ubicación o contacto: pasa a una persona (suele ser un comprobante,
 *   un reclamo o una dirección).
 * - Sticker: sigue el camino normal, el modelo ve "[mandó un sticker]".
 * Devuelve `null` si hay texto para responder.
 */
export function decideMediaReply(messages: HistoryMessage[], trato: Trato): MediaDecision | null {
  // Lo que el cliente mandó desde la última respuesta: si ahí hay texto, se contesta el texto.
  const pending: HistoryMessage[] = [];
  let index = messages.length - 1;
  for (; index >= 0 && messages[index]!.sender === 'contact'; index -= 1) {
    pending.unshift(messages[index]!);
  }
  const media = pending.filter((message) => isBareMedia(message) && message.contentType !== 'sticker');
  if (media.length === 0) {
    return null;
  }

  const toReview = media.find((message) => message.contentType !== 'audio');
  if (toReview) {
    return {
      escalate: true,
      reason: `archivo_recibido:${toReview.contentType}`,
      handoffMessage: '¡Recibido! Se lo paso a una persona del equipo para que lo revise.',
    };
  }

  if (pending.some((message) => message.content.trim() !== '')) {
    return null;
  }
  const alreadyAsked = messages.slice(0, index + 1).some((message) => isBareMedia(message, 'audio'));
  if (alreadyAsked) {
    return {
      escalate: true,
      reason: 'archivo_recibido:audio',
      handoffMessage: 'Le paso tus audios a una persona del equipo para que te responda.',
    };
  }
  const ask =
    trato === 'usted'
      ? '¿Me lo puede escribir?'
      : trato === 'tu'
        ? '¿Me lo puedes escribir?'
        : '¿Me lo podés escribir?';
  return { reply: `Por ahora no puedo escuchar audios. ${ask} Así te respondo enseguida.` };
}
