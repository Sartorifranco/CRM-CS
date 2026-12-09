const LABELS: Record<string, string> = {
  audio: '🎤 Audio',
  image: '📷 Imagen',
  video: '🎬 Video',
  document: '📎 Archivo',
  sticker: 'Sticker',
  location: '📍 Ubicación',
  contact: '👤 Contacto',
}

/** Nombre de un mensaje que no es texto; `null` si es texto. */
export function mediaLabel(contentType: string | null | undefined): string | null {
  return contentType ? (LABELS[contentType] ?? null) : null
}

/** Texto para listas: "🎤 Audio", "📷 Imagen · ¿tienen este?" o el mensaje tal cual. */
export function messagePreview(
  content: string | null | undefined,
  contentType: string | null | undefined,
): string {
  return [mediaLabel(contentType), content?.trim()].filter(Boolean).join(' · ')
}
