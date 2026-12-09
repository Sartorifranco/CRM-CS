import { useState, type FormEvent } from 'react'
import { useToast } from '../context/ToastContext.tsx'
import { ApiError, createTask, type FollowUpTask } from '../lib/api.ts'

function defaultDueAt(): string {
  const date = new Date()
  date.setDate(date.getDate() + 1)
  date.setHours(9, 0, 0, 0)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

interface FollowUpTaskFormProps {
  conversationId?: string
  dealId?: string
  defaultTitle?: string
  submitLabel?: string
  onCreated: (task: FollowUpTask) => void
  onCancel?: () => void
}

export function FollowUpTaskForm({
  conversationId,
  dealId,
  defaultTitle = '',
  submitLabel = 'Crear tarea',
  onCreated,
  onCancel,
}: FollowUpTaskFormProps) {
  const toast = useToast()
  const [title, setTitle] = useState(defaultTitle)
  const [dueAt, setDueAt] = useState(defaultDueAt)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmedTitle = title.trim()
    if (!trimmedTitle) {
      setError('El título no puede estar vacío.')
      return
    }
    const dueDate = new Date(dueAt)
    if (Number.isNaN(dueDate.getTime())) {
      setError('La fecha no es válida.')
      return
    }

    setSubmitting(true)
    setError(null)
    try {
      const task = await createTask({
        title: trimmedTitle,
        dueAt: dueDate.toISOString(),
        ...(conversationId ? { conversationId } : {}),
        ...(dealId ? { dealId } : {}),
      })
      setTitle(defaultTitle)
      setDueAt(defaultDueAt())
      toast.success(`Tarea creada: ${task.title}`)
      onCreated(task)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo crear la tarea.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form className="pipeline-form" onSubmit={(event) => void handleSubmit(event)}>
      <label>
        Título
        <input
          className="input"
          type="text"
          value={title}
          maxLength={200}
          onChange={(event) => setTitle(event.target.value)}
          required
        />
      </label>
      <label>
        Fecha
        <input
          className="input"
          type="datetime-local"
          value={dueAt}
          onChange={(event) => setDueAt(event.target.value)}
          required
        />
      </label>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="pipeline-form-actions">
        <button className="btn btn-primary" type="submit" disabled={submitting}>
          {submitting ? 'Creando…' : submitLabel}
        </button>
        {onCancel ? (
          <button className="btn btn-secondary" type="button" onClick={onCancel} disabled={submitting}>
            Cancelar
          </button>
        ) : null}
      </div>
    </form>
  )
}
