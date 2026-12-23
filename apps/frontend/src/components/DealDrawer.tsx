import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { useToast } from '../context/ToastContext.tsx'
import { QuoteEditor, type QuoteEditorTarget } from './QuoteEditor.tsx'
import { QUOTE_STATUS_LABEL, QUOTE_STATUS_TAG, formatCents } from '../lib/quoteText.ts'
import { FollowUpTaskForm } from './FollowUpTaskForm.tsx'
import {
  ApiError,
  getAuditLog,
  getTasks,
  listQuotes,
  updateDeal,
  updateTask,
  type AuditLogEntry,
  type Deal,
  type DealStage,
  type FollowUpTask,
  type Quote,
} from '../lib/api.ts'
import { contactDisplayName, contactSecondaryId } from '../lib/contactLabel.ts'

const STAGE_LABEL: Record<DealStage, string> = {
  new: 'Nuevo',
  qualifying: 'En conversación',
  proposal: 'Presupuesto enviado',
  negotiation: 'Negociando',
  won: 'Ganado',
  lost: 'Perdido',
}

const STAGES: DealStage[] = ['new', 'qualifying', 'proposal', 'negotiation', 'won', 'lost']

const wholePesos = new Intl.NumberFormat('es-AR', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
})

const pesosWithCents = new Intl.NumberFormat('es-AR', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

function formatMoney(cents: number): string {
  const formatted = (cents % 100 === 0 ? wholePesos : pesosWithCents).format(cents / 100)
  return `$ ${formatted}`
}

function formatAuditAction(action: string): string {
  const labels: Record<string, string> = {
    'deal.created': 'Negocio creado',
    'deal.stage_changed': 'Cambio de etapa',
    'deal.assigned': 'Responsable asignado',
    'deal.deleted': 'Negocio borrado',
    'quote.sent': 'Presupuesto enviado',
    'quote.accepted': 'Presupuesto aceptado',
    'quote.rejected': 'Presupuesto rechazado',
  }
  return labels[action] ?? action
}

interface TeamMember {
  id: string
  name: string
}

interface DealDrawerProps {
  deal: Deal
  team: TeamMember[]
  onClose: () => void
  onUpdated: (deal: Deal) => void
}

export function DealDrawer({ deal, team, onClose, onUpdated }: DealDrawerProps) {
  const toast = useToast()
  const [title, setTitle] = useState(deal.title)
  const [valueText, setValueText] = useState(String(deal.value / 100))
  const [stage, setStage] = useState<DealStage>(deal.stage)
  const [notes, setNotes] = useState(deal.notes)
  const [assignedUserId, setAssignedUserId] = useState(deal.assignedUserId ?? '')
  const [saving, setSaving] = useState(false)
  const [tasks, setTasks] = useState<FollowUpTask[]>([])
  const [history, setHistory] = useState<AuditLogEntry[]>([])
  const [showTaskForm, setShowTaskForm] = useState(false)
  const [loadingExtra, setLoadingExtra] = useState(true)
  const [quotes, setQuotes] = useState<Quote[]>([])
  const [quoteTarget, setQuoteTarget] = useState<QuoteEditorTarget | null>(null)

  const loadQuotes = useCallback(() => {
    listQuotes({ dealId: deal.id })
      .then(setQuotes)
      .catch(() => setQuotes([]))
  }, [deal.id])

  useEffect(() => {
    loadQuotes()
  }, [loadQuotes])

  useEffect(() => {
    setTitle(deal.title)
    setValueText(String(deal.value / 100))
    setStage(deal.stage)
    setNotes(deal.notes)
    setAssignedUserId(deal.assignedUserId ?? '')
  }, [deal])

  useEffect(() => {
    let cancelled = false
    setLoadingExtra(true)
    Promise.all([
      getTasks({ dealId: deal.id }),
      getAuditLog({ entityType: 'deal', entityId: deal.id, limit: 30 }),
    ])
      .then(([taskList, auditList]) => {
        if (!cancelled) {
          setTasks(taskList)
          setHistory(auditList)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTasks([])
          setHistory([])
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingExtra(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [deal.id])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // Con el presupuesto abierto, Escape cierra solo ese.
      if (event.key === 'Escape' && !quoteTarget) {
        onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previous
    }
  }, [onClose, quoteTarget])

  async function save(patch: Parameters<typeof updateDeal>[1]) {
    setSaving(true)
    try {
      const updated = await updateDeal(deal.id, patch)
      onUpdated(updated)
      toast.success('Oportunidad actualizada.')
      return updated
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo guardar la oportunidad.')
      return null
    } finally {
      setSaving(false)
    }
  }

  async function handleSaveBasics(event: FormEvent) {
    event.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) {
      toast.error('El título no puede estar vacío.')
      return
    }
    const pesos = Number(valueText.replace(',', '.'))
    if (!Number.isFinite(pesos) || pesos < 0) {
      toast.error('El valor no es válido.')
      return
    }
    const cents = Math.round(pesos * 100)
    await save({
      title: trimmed,
      value: cents,
      stage,
      notes,
      assignedUserId: assignedUserId || null,
    })
  }

  async function toggleTask(task: FollowUpTask) {
    try {
      const updated = await updateTask(task.id, {
        status: task.status === 'done' ? 'pending' : 'done',
      })
      setTasks((current) => current.map((item) => (item.id === updated.id ? updated : item)))
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo actualizar la tarea.')
    }
  }

  const contactName = contactDisplayName(deal.contact, deal.contact.channelType)
  const secondaryId = contactSecondaryId(deal.contact, deal.contact.channelType)

  return (
    <>
    <div className="drawer-backdrop" onMouseDown={onClose}>
      <aside
        className="deal-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Oportunidad ${deal.title}`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="deal-drawer-head">
          <div>
            <p className="eyebrow">Ficha de la oportunidad</p>
            <h2 className="h3">{deal.title}</h2>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Cerrar">
            ×
          </button>
        </header>

        <form className="deal-drawer-form" onSubmit={(event) => void handleSaveBasics(event)}>
          <label className="field">
            <span>Título</span>
            <input
              className="input"
              value={title}
              maxLength={200}
              onChange={(event) => setTitle(event.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Valor</span>
            <input
              className="input"
              type="number"
              min="0"
              step="0.01"
              value={valueText}
              onChange={(event) => setValueText(event.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Etapa</span>
            <select
              className="select"
              value={stage}
              onChange={(event) => setStage(event.target.value as DealStage)}
            >
              {STAGES.map((option) => (
                <option key={option} value={option}>
                  {STAGE_LABEL[option]}
                </option>
              ))}
            </select>
          </label>
          <div className="field">
            <span>Contacto</span>
            <div className="deal-drawer-contact">
              <strong>{contactName}</strong>
              {secondaryId ? <span className="muted">{secondaryId}</span> : null}
              {deal.conversationId ? (
                <Link className="table-link" to={`/bandeja?conversation=${deal.conversationId}`}>
                  Ver conversación
                </Link>
              ) : null}
            </div>
          </div>
          <label className="field">
            <span>Responsable</span>
            <select
              className="select"
              value={assignedUserId}
              onChange={(event) => setAssignedUserId(event.target.value)}
            >
              <option value="">Sin asignar</option>
              {team.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Notas</span>
            <textarea
              className="input"
              rows={4}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-ink" disabled={saving}>
            {saving ? 'Guardando…' : 'Guardar cambios'}
          </button>
        </form>

        <section className="deal-drawer-section">
          <div className="deal-drawer-section-h">
            <h3 className="h3">Presupuestos</h3>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setQuoteTarget({ dealId: deal.id, contactName: deal.contact.name })}
            >
              Nuevo
            </button>
          </div>
          {quotes.length === 0 ? <p className="muted">Sin presupuestos todavía.</p> : null}
          <ul className="deal-drawer-list">
            {quotes.map((quote) => (
              <li key={quote.id}>
                <button type="button" className="deal-quote-row" onClick={() => setQuoteTarget({ quoteId: quote.id })}>
                  <span>N.º {quote.number}</span>
                  <span className="num">{formatCents(quote.total)}</span>
                  <span className={QUOTE_STATUS_TAG[quote.displayStatus]}>{QUOTE_STATUS_LABEL[quote.displayStatus]}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section className="deal-drawer-section">
          <div className="deal-drawer-section-h">
            <h3 className="h3">Tareas</h3>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setShowTaskForm((open) => !open)}
            >
              {showTaskForm ? 'Cancelar' : 'Agregar'}
            </button>
          </div>
          {showTaskForm ? (
            <FollowUpTaskForm
              dealId={deal.id}
              defaultTitle={`Seguimiento: ${deal.title}`}
              submitLabel="Agregar tarea"
              onCreated={(task) => {
                setTasks((current) => [task, ...current])
                setShowTaskForm(false)
              }}
              onCancel={() => setShowTaskForm(false)}
            />
          ) : null}
          {loadingExtra ? <p className="muted">Cargando tareas…</p> : null}
          {!loadingExtra && tasks.length === 0 ? <p className="muted">Sin tareas todavía.</p> : null}
          <ul className="deal-drawer-list">
            {tasks.map((task) => (
              <li key={task.id}>
                <label className="deal-task-row">
                  <input
                    type="checkbox"
                    checked={task.status === 'done'}
                    onChange={() => void toggleTask(task)}
                  />
                  <span className={task.status === 'done' ? 'is-done' : undefined}>{task.title}</span>
                </label>
              </li>
            ))}
          </ul>
        </section>

        <section className="deal-drawer-section">
          <h3 className="h3">Historial</h3>
          {loadingExtra ? <p className="muted">Cargando historial…</p> : null}
          {!loadingExtra && history.length === 0 ? <p className="muted">Sin eventos todavía.</p> : null}
          <ul className="deal-drawer-list">
            {history.map((entry) => (
              <li key={entry.id} className="deal-history-row">
                <strong>{formatAuditAction(entry.action)}</strong>
                <span className="muted">
                  {entry.actor?.name ?? 'Sistema'} · {new Date(entry.createdAt).toLocaleString('es-AR')}
                </span>
                {entry.action === 'deal.stage_changed' &&
                typeof entry.metadata.from === 'string' &&
                typeof entry.metadata.to === 'string' ? (
                  <span className="muted">
                    {STAGE_LABEL[entry.metadata.from as DealStage] ?? entry.metadata.from}
                    {' → '}
                    {STAGE_LABEL[entry.metadata.to as DealStage] ?? entry.metadata.to}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="muted deal-drawer-value">Valor actual: {formatMoney(deal.value)}</p>
        </section>
      </aside>
    </div>
    <QuoteEditor
      target={quoteTarget}
      onClose={() => setQuoteTarget(null)}
      onChanged={() => {
        loadQuotes()
        getTasks({ dealId: deal.id }).then(setTasks).catch(() => undefined)
      }}
    />
    </>
  )
}
