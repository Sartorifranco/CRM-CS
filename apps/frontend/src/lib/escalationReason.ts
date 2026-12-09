import { mediaLabel } from './messageType.ts'

const REASONS: Record<string, string> = {
  error_ia: 'La IA no está conectada o no pudo responder',
  sin_configuracion_ia: 'El asistente no está configurado',
  max_attempts: 'La IA no lo resolvió en varios intentos',
  autonomia_manual: 'Este asistente pasa todo a tu equipo',
  requiere_aprobacion: 'La IA preparó una respuesta para que la apruebes',
  demasiadas_acciones: 'La IA necesitó demasiados pasos',
  cupo_ia: 'Sin cupo de IA este mes',
  error_envio: 'La IA no pudo enviar su respuesta: contestale vos',
  tope_mensajes: 'La conversación con la IA se hizo demasiado larga',
}

/** Traduce el motivo que guarda el backend a una frase para quien atiende. */
export function describeEscalationReason(reason: string | null | undefined): string | null {
  const value = reason?.trim() ?? ''
  if (!value) {
    return null
  }
  if (value.startsWith('palabra_clave:')) {
    const keyword = value.slice('palabra_clave:'.length).trim()
    return keyword ? `El cliente escribió «${keyword}»` : null
  }
  if (value.startsWith('derivado_ia:')) {
    const motivo = value.slice('derivado_ia:'.length).trim()
    return motivo ? `La IA lo pasó a tu equipo: ${motivo}` : 'La IA lo pasó a tu equipo'
  }
  if (value.startsWith('archivo_recibido:')) {
    const label = mediaLabel(value.slice('archivo_recibido:'.length))
    return label ? `Mandó algo que la IA no puede revisar: ${label}` : 'Mandó un archivo para revisar'
  }
  return REASONS[value] ?? null
}
