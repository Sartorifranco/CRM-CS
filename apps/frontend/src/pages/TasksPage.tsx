import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { FollowUpTaskForm } from '../components/FollowUpTaskForm.tsx'
import { InitialsAvatar } from '../components/InitialsAvatar.tsx'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { ProductAccessBlocked } from '../components/ProductAccessBlocked.tsx'
import {
  ApiError,
  deleteTask,
  getTasks,
  isProductNotEnabledError,
  updateTask,
  type FollowUpTask,
  type FollowUpTaskStatus,
} from '../lib/api.ts'
import { contactDisplayName } from '../lib/contactLabel.ts'

type FilterMode = 'pending' | 'done' | 'mine'

const TASK_FILTERS: { id: FilterMode; label: string }[] = [
  { id: 'pending', label: 'Pendientes' },
  { id: 'done', label: 'Hechas' },
  { id: 'mine', label: 'Asignadas a mí' },
]

const dateFormat = new Intl.DateTimeFormat('es-AR', {
  dateStyle: 'short',
  timeStyle: 'short',
})

function formatDueAt(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }
  return dateFormat.format(date)
}

function isOverdue(task: FollowUpTask): boolean {
  return task.status === 'pending' && new Date(task.dueAt).getTime() < Date.now()
}

function conversationLabel(task: FollowUpTask): string {
  if (!task.conversation) {
    return ''
  }
  return contactDisplayName(task.conversation.contact, task.conversation.channel?.type)
}

export function TasksPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const [tasks, setTasks] = useState<FollowUpTask[]>([])
  const [filterMode, setFilterMode] = useState<FilterMode>('pending')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [productLocked, setProductLocked] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async (mode: FilterMode) => {
    const query =
      mode === 'mine' ? { assignedToMe: true as const } : { status: mode as FollowUpTaskStatus }
    const data = await getTasks(query)
    setTasks(data)
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setProductLocked(false)
    load(filterMode)
      .then(() => {
        if (!cancelled) {
          setError(null)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          if (isProductNotEnabledError(caught)) {
            setProductLocked(true)
            setError(null)
          } else {
            setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar las tareas.')
          }
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [filterMode, load])

  async function handleStatus(task: FollowUpTask, status: FollowUpTaskStatus) {
    setBusyId(task.id)
    try {
      await updateTask(task.id, { status })
      await load(filterMode)
      toast.success(status === 'done' ? 'Tarea marcada como hecha.' : 'Tarea marcada como pendiente.')
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo actualizar la tarea.')
    } finally {
      setBusyId(null)
    }
  }

  async function handleDelete(task: FollowUpTask) {
    const accepted = await confirm({
      title: 'Borrar tarea',
      message: `¿Borrar “${task.title}”?`,
      confirmLabel: 'Borrar',
      tone: 'danger',
    })
    if (!accepted) {
      return
    }
    setBusyId(task.id)
    try {
      await deleteTask(task.id)
      setTasks((current) => current.filter((item) => item.id !== task.id))
      toast.success(`Tarea borrada: ${task.title}`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo borrar la tarea.')
    } finally {
      setBusyId(null)
    }
  }

  if (productLocked) {
    return (
      <div className="tasks-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Operación diaria</p>
            <h1 className="h1">Tareas</h1>
          </div>
        </div>
        <ProductAccessBlocked productName="Kora CRM" />
      </div>
    )
  }

  return (
    <div className="tasks-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Operación diaria</p>
          <h1 className="h1">Tareas</h1>
          <p className="muted">Recordatorios de seguimiento. Las vencidas siguen en la lista.</p>
        </div>
        <button
          type="button"
          className={formOpen ? 'btn btn-ghost btn-sm' : 'btn btn-ink btn-sm'}
          aria-expanded={formOpen}
          onClick={() => setFormOpen((open) => !open)}
        >
          {formOpen ? 'Cerrar' : 'Nueva tarea'}
        </button>
      </div>

      {formOpen ? (
        <section className="card pipeline-form-panel campaigns-form">
          <h2 className="h2">Nueva tarea</h2>
          <FollowUpTaskForm
            onCreated={() => {
              setFormOpen(false)
              load(filterMode).catch((caught: unknown) => {
                setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar las tareas.')
              })
            }}
          />
        </section>
      ) : null}

      <div className="segmented conversation-filters" role="group" aria-label="Filtrar tareas">
        {TASK_FILTERS.map((filter) => (
          <button
            key={filter.id}
            type="button"
            className={filterMode === filter.id ? 'is-active' : ''}
            aria-pressed={filterMode === filter.id}
            onClick={() => setFilterMode(filter.id)}
          >
            {filter.label}
          </button>
        ))}
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {loading ? <p className="muted">Cargando tareas…</p> : null}

      {!loading && tasks.length === 0 ? (
        <p className="muted">No hay tareas para este filtro.</p>
      ) : null}

      {tasks.length > 0 ? (
        <div className="card table-wrap">
          <table className="table table-cards">
            <thead>
              <tr>
                <th>Título</th>
                <th>Fecha</th>
                <th>Asignada a</th>
                <th>Origen</th>
                <th>Acciones</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => {
                const overdue = isOverdue(task)
                const busy = busyId === task.id
                return (
                  <tr key={task.id}>
                    <td data-label="Título">{task.title}</td>
                    <td data-label="Fecha" className={overdue ? 'is-overdue' : undefined}>
                      {formatDueAt(task.dueAt)}
                      {overdue ? ' · vencida' : ''}
                    </td>
                    <td data-label="Asignada a">
                      {task.assignedUser ? (
                        <span className="person-line">
                          <InitialsAvatar
                            name={task.assignedUser.name}
                            seed={task.assignedUser.id}
                            size="sm"
                          />
                          <span>{task.assignedUser.name}</span>
                        </span>
                      ) : (
                        'Sin asignar'
                      )}
                    </td>
                    <td data-label="Origen">
                      {task.conversation ? (
                        <Link className="table-link" to={`/bandeja?conversation=${task.conversation.id}`}>
                          {conversationLabel(task)}
                        </Link>
                      ) : null}
                      {task.conversation && task.deal ? ' · ' : null}
                      {task.deal ? (
                        <Link className="table-link" to={`/pipeline?deal=${task.deal.id}`}>
                          {task.deal.title}
                        </Link>
                      ) : null}
                      {!task.conversation && !task.deal ? <span className="muted">Suelta</span> : null}
                    </td>
                    <td data-label="Acciones">
                      <div className="conversation-row-meta">
                        {task.status === 'pending' ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => void handleStatus(task, 'done')}
                            disabled={busy}
                          >
                            Marcar hecha
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => void handleStatus(task, 'pending')}
                            disabled={busy}
                          >
                            Reabrir
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => void handleDelete(task)}
                          disabled={busy}
                        >
                          Borrar
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  )
}
