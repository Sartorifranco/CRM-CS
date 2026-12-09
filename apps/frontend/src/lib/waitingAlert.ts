const STORAGE_KEY = 'kora.alerts'

export function alertsEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

/** Prende o apaga los avisos. Al prenderlos pide permiso para las notificaciones del navegador. */
export async function setAlertsEnabled(enabled: boolean): Promise<void> {
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // Modo privado: vale hasta cerrar la pestaña.
  }
  if (enabled && 'Notification' in window && Notification.permission === 'default') {
    await Notification.requestPermission()
  }
}

/** Dos notas cortas, generadas acá para no depender de un archivo de sonido. */
function playChime(): void {
  try {
    const audio = new AudioContext()
    for (const [index, frequency] of [660, 880].entries()) {
      const tone = audio.createOscillator()
      const volume = audio.createGain()
      const start = audio.currentTime + index * 0.16
      tone.frequency.value = frequency
      volume.gain.setValueAtTime(0.0001, start)
      volume.gain.exponentialRampToValueAtTime(0.15, start + 0.02)
      volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.3)
      tone.connect(volume).connect(audio.destination)
      tone.start(start)
      tone.stop(start + 0.32)
    }
    window.setTimeout(() => void audio.close(), 800)
  } catch {
    // Algunos navegadores bloquean el audio hasta el primer clic.
  }
}

/** Avisa que hay gente nueva esperando. La notificación solo aparece si no se está mirando Kora. */
export function alertWaiting(count: number): void {
  if (!alertsEnabled()) {
    return
  }
  playChime()
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const notification = new Notification('Un cliente te está esperando', {
        body: count === 1 ? 'Hay 1 conversación para atender.' : `Hay ${count} conversaciones para atender.`,
        tag: 'kora-waiting',
      })
      notification.onclick = () => {
        window.focus()
        notification.close()
      }
    } catch {
      // Chrome en Android no permite crear notificaciones desde la página.
    }
  }
}
