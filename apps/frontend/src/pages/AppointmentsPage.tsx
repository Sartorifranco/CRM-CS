import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { InitialsAvatar } from '../components/InitialsAvatar.tsx'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import {
  ApiError,
  createAppointment,
  deleteAppointment,
  getAppointments,
  getContacts,
  updateAppointment,
  type Appointment,
  type AppointmentStatus,
  type DealContact,
} from '../lib/api.ts'
import { contactDisplayName } from '../lib/contactLabel.ts'

type FilterMode = AppointmentStatus | 'all'

const FILTERS: { id: FilterMode; label: string }[] = [
  { id: 'scheduled', label: 'Agendados' },
  { id: 'completed', label: 'Completados' },
  { id: 'cancelled', label: 'Cancelados' },
  { id: 'all', label: 'Todos' },
]

const STATUS_LABELS: Record<AppointmentStatus, string> = {
  scheduled: 'Agendado',
  completed: 'Completado',
  cancelled: 'Cancelado',
}

const dateFormat = new Intl.DateTimeFormat('es-AR', {
  dateStyle: 'short',
  timeStyle: 'short',
})

function formatScheduledAt(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : dateFormat.format(date)
}

function defaultScheduledAt(): string {
  const date = new Date()
  date.setDate(date.getDate() + 1)
  date.setHours(10, 0, 0, 0)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function isUpcoming(appointment: Appointment): boolean {
  return appointment.status === 'scheduled' && new Date(appointment.scheduledAt).getTime() >= Date.now()
}

/** Próximos primero (los más cercanos arriba); después el resto, del más reciente al más viejo. */
function sortAppointments(items: Appointment[]): Appointment[] {
  const time = (item: Appointment) => new Date(item.scheduledAt).getTime()
  const upcoming = items.filter(isUpcoming).sort((a, b) => time(a) - time(b))
  const rest = items.filter((item) => !isUpcoming(item)).sort((a, b) => time(b) - time(a))
  return [...upcoming, ...rest]
}

function contactLabel(appointment: Appointment): string {
  return contactDisplayName(appointment.contact, appointment.contact.channelType)
}

interface AppointmentFormProps {
  contacts: DealContact[]
  onCreated: (appointment: Appointment) => void
}

function AppointmentForm({ contacts, onCreated }: AppointmentFormProps) {
  const toast = useToast()
  const [contactId, setContactId] = useState(contacts[0]?.id ?? '')
  const [title, setTitle] = useState('')
  const [scheduledAt, setScheduledAt] = useState(defaultScheduledAt)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const selectedContactId = contactId || contacts[0]?.id || ''

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    const trimmedTitle = title.trim()
    if (!selectedContactId) {
      setError('Elegí un contacto.')
      return
    }
    if (!trimmedTitle) {
      setError('El motivo no puede estar vacío.')
      return
    }
    const date = new Date(scheduledAt)
    if (Number.isNaN(date.getTime())) {
      setError('La fecha no es válida.')
      return
    }

    setSubmitting(true)
    try {
      const created = await createAppointment({
        contactId: selectedContactId,
        title: trimmedTitle,
        scheduledAt: date.toISOString(),
      })
      setTitle('')
      setScheduledAt(defaultScheduledAt())
      toast.success(`Turno creado: ${created.title}`)
      onCreated(created)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo crear el turno.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form className="pipeline-form" onSubmit={(event) => void handleSubmit(event)}>
      <label>
        Contacto
        <select
          className="select"
          value={selectedContactId}
          onChange={(event) => setContactId(event.target.value)}
          disabled={submitting || contacts.length === 0}
          required
        >
          {contacts.length === 0 ? <option value="">Sin contactos</option> : null}
          {contacts.map((contact) => (
            <option key={contact.id} value={contact.id}>
              {contactDisplayName(contact, contact.channelType)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Motivo
        <input
          className="input"
          type="text"
          value={title}
          maxLength={200}
          onChange={(event) => setTitle(event.target.value)}
          required
          disabled={submitting}
        />
      </label>
      <label>
        Fecha y hora
        <input
          className="input"
          type="datetime-local"
          value={scheduledAt}
          onChange={(event) => setScheduledAt(event.target.value)}
          required
          disabled={submitting}
        />
      </label>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="pipeline-form-actions">
        <button
          className="btn btn-ink"
          type="submit"
          disabled={submitting || contacts.length === 0}
        >
          {submitting ? 'Creando…' : 'Crear turno'}
        </button>
      </div>
    </form>
  )
}

export function AppointmentsPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const [appointments, setAppointments] = useState<Appointment[]>([])
  const [contacts, setContacts] = useState<DealContact[]>([])
  const [filterMode, setFilterMode] = useState<FilterMode>('scheduled')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async (mode: FilterMode) => {
    const data = await getAppointments(mode === 'all' ? undefined : { status: mode })
    setAppointments(sortAppointments(data))
  }, [])

  useEffect(() => {
    let cancelled = false
    getContacts()
      .then((data) => {
        if (!cancelled) {
          setContacts(data)
        }
      })
      .catch(() => {
        // Sin contactos el formulario queda deshabilitado; la lista sigue funcionando.
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    load(filterMode)
      .then(() => {
        if (!cancelled) {
          setError(null)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar los turnos.')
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

  async function handleStatus(appointment: Appointment, status: AppointmentStatus) {
    setBusyId(appointment.id)
    try {
      await updateAppointment(appointment.id, { status })
      await load(filterMode)
      toast.success(
        status === 'completed'
          ? 'Turno marcado como completado.'
          : status === 'cancelled'
            ? 'Turno cancelado.'
            : 'Turno vuelto a agendar.',
      )
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo actualizar el turno.')
    } finally {
      setBusyId(null)
    }
  }

  async function handleDelete(appointment: Appointment) {
    const accepted = await confirm({
      title: 'Borrar turno',
      message: `¿Borrar el turno “${appointment.title}”?`,
      confirmLabel: 'Borrar',
      tone: 'danger',
    })
    if (!accepted) {
      return
    }
    setBusyId(appointment.id)
    try {
      await deleteAppointment(appointment.id)
      setAppointments((current) => current.filter((item) => item.id !== appointment.id))
      toast.success(`Turno borrado: ${appointment.title}`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo borrar el turno.')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="appointments-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Operación diaria</p>
          <h1 className="h1">Turnos</h1>
          <p className="muted">Los que agenda la IA en las conversaciones y los que cargás a mano.</p>
        </div>
        <button
          type="button"
          className={formOpen ? 'btn btn-ghost btn-sm' : 'btn btn-ink btn-sm'}
          aria-expanded={formOpen}
          onClick={() => setFormOpen((open) => !open)}
        >
          {formOpen ? 'Cerrar' : 'Nuevo turno'}
        </button>
      </div>

      {formOpen ? (
        <section className="card pipeline-form-panel campaigns-form">
          <h2 className="h2">Nuevo turno</h2>
          <AppointmentForm
            contacts={contacts}
            onCreated={() => {
              setFormOpen(false)
              load(filterMode).catch((caught: unknown) => {
                setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar los turnos.')
              })
            }}
          />
        </section>
      ) : null}

      <div className="segmented conversation-filters" role="group" aria-label="Filtrar turnos">
        {FILTERS.map((filter) => (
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
      {loading ? <p className="muted">Cargando turnos…</p> : null}

      {!loading && appointments.length === 0 ? (
        <p className="muted">No hay turnos para este filtro.</p>
      ) : null}

      {appointments.length > 0 ? (
        <div className="card table-wrap">
          <table className="table table-cards">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Motivo</th>
                <th>Contacto</th>
                <th>Estado</th>
                <th>Acciones</th>
              </tr>
            </thead>
            <tbody>
              {appointments.map((appointment) => {
                const busy = busyId === appointment.id
                return (
                  <tr key={appointment.id}>
                    <td data-label="Fecha">{formatScheduledAt(appointment.scheduledAt)}</td>
                    <td data-label="Motivo">{appointment.title}</td>
                    <td data-label="Contacto">
                      <span className="person-line">
                        <InitialsAvatar
                          name={contactLabel(appointment)}
                          seed={appointment.contact.id}
                          size="sm"
                        />
                        {appointment.conversationId ? (
                          <Link
                            className="table-link"
                            to={`/bandeja?conversation=${appointment.conversationId}`}
                          >
                            {contactLabel(appointment)}
                          </Link>
                        ) : (
                          <span>{contactLabel(appointment)}</span>
                        )}
                      </span>
                    </td>
                    <td data-label="Estado">
                      <span
                        className={
                          appointment.status === 'completed'
                            ? 'tag tag-mint'
                            : appointment.status === 'cancelled'
                              ? 'tag tag-neutral'
                              : 'tag tag-sage'
                        }
                      >
                        {STATUS_LABELS[appointment.status]}
                      </span>
                    </td>
                    <td data-label="Acciones">
                      <div className="conversation-row-meta">
                        {appointment.status === 'scheduled' ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => void handleStatus(appointment, 'completed')}
                              disabled={busy}
                            >
                              Marcar completado
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => void handleStatus(appointment, 'cancelled')}
                              disabled={busy}
                            >
                              Cancelar
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => void handleStatus(appointment, 'scheduled')}
                            disabled={busy}
                          >
                            Reabrir
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => void handleDelete(appointment)}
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
