export type ToastTone = 'success' | 'error' | 'info'

export interface ToastRecord {
  id: number
  tone: ToastTone
  message: string
}

const TONE_LABEL: Record<ToastTone, string> = {
  success: 'Listo',
  error: 'Error',
  info: 'Aviso',
}

export function ToastStack({
  toasts,
  onDismiss,
}: {
  toasts: ToastRecord[]
  onDismiss: (id: number) => void
}) {
  if (toasts.length === 0) {
    return null
  }

  return (
    <div className="toast-stack" aria-live="polite" aria-relevant="additions">
      {toasts.map((toast) => (
        <article
          key={toast.id}
          className={`toast toast-${toast.tone}`}
          role={toast.tone === 'error' ? 'alert' : 'status'}
        >
          <p className="toast-kicker">{TONE_LABEL[toast.tone]}</p>
          <p className="toast-message">{toast.message}</p>
          <button
            type="button"
            className="toast-close"
            aria-label="Cerrar notificación"
            onClick={() => onDismiss(toast.id)}
          >
            ×
          </button>
          <span className="toast-progress" aria-hidden="true" />
        </article>
      ))}
    </div>
  )
}
