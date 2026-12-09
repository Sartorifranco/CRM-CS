import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { DealForm } from '../components/DealForm.tsx'
import { DealDrawer } from '../components/DealDrawer.tsx'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { Modal } from '../components/Modal.tsx'
import { CHANNEL_LABEL, type ChannelKind } from '../components/ChannelIcon.tsx'
import { InitialsAvatar } from '../components/InitialsAvatar.tsx'
import { FollowUpTaskForm } from '../components/FollowUpTaskForm.tsx'
import { ProductAccessBlocked } from '../components/ProductAccessBlocked.tsx'
import {
  ApiError,
  apiFetch,
  deleteDeal,
  getContacts,
  getDeals,
  getTasks,
  isProductNotEnabledError,
  updateDeal,
  type Deal,
  type DealContact,
  type DealStage,
} from '../lib/api.ts'
import { contactDisplayName } from '../lib/contactLabel.ts'
import { type Conversation } from './InboxPage.tsx'

const OPEN_STAGES: DealStage[] = ['new', 'qualifying', 'proposal', 'negotiation']
const ALL_STAGES: DealStage[] = [...OPEN_STAGES, 'won', 'lost']

const STAGE_LABEL: Record<DealStage, string> = {
  new: 'Nuevo',
  qualifying: 'En conversación',
  proposal: 'Presupuesto enviado',
  negotiation: 'Negociando',
  won: 'Ganado',
  lost: 'Perdido',
}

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

function formatCompact(cents: number): string {
  const amount = cents / 100
  if (amount >= 1_000_000) {
    const millions = Math.round((amount / 1_000_000) * 10) / 10
    const text = new Intl.NumberFormat('es-AR', {
      minimumFractionDigits: Number.isInteger(millions) ? 0 : 1,
      maximumFractionDigits: 1,
    }).format(millions)
    return `$ ${text} M`
  }
  if (amount >= 1000) {
    const thousands = Math.round((amount / 1000) * 10) / 10
    const text = new Intl.NumberFormat('es-AR', {
      minimumFractionDigits: Number.isInteger(thousands) ? 0 : 1,
      maximumFractionDigits: 1,
    }).format(thousands)
    return `$ ${text} mil`
  }
  return formatMoney(cents)
}

function channelTagClass(channel: ChannelKind): string {
  return channel === 'email' ? 'tag tag-amber' : 'tag tag-sage'
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1)
}

function isThisMonth(iso: string | null): boolean {
  if (!iso) {
    return false
  }
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) {
    return false
  }
  return date >= startOfMonth(new Date())
}

interface TeamMember {
  id: string
  name: string
  email: string
  role: 'admin' | 'agent'
}

export function PipelinePage() {
  const toast = useToast()
  const confirm = useConfirm()
  const [deals, setDeals] = useState<Deal[]>([])
  const [contacts, setContacts] = useState<DealContact[]>([])
  const [team, setTeam] = useState<TeamMember[]>([])
  const [conversationChannels, setConversationChannels] = useState<Record<string, ChannelKind>>({})
  const [overdueDealIds, setOverdueDealIds] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [productLocked, setProductLocked] = useState(false)
  const [showForm, setShowForm] = useState(false)
  const [selectedDealId, setSelectedDealId] = useState<string | null>(null)
  const [menuDealId, setMenuDealId] = useState<string | null>(null)
  const [taskDealId, setTaskDealId] = useState<string | null>(null)
  const [moveDealId, setMoveDealId] = useState<string | null>(null)
  const [closedPanel, setClosedPanel] = useState<'won' | 'lost' | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropStage, setDropStage] = useState<DealStage | null>(null)
  const dragOrigin = useRef<{ id: string; stage: DealStage } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [searchParams] = useSearchParams()
  const highlightedDealId = searchParams.get('deal')

  const load = useCallback(async () => {
    const [contactList, conversationList, teamList, pendingTasks, ...dealLists] = await Promise.all([
      getContacts(),
      apiFetch<Conversation[]>('/conversations').catch(() => [] as Conversation[]),
      apiFetch<TeamMember[]>('/team').catch(() => [] as TeamMember[]),
      getTasks({ status: 'pending' }).catch(() => []),
      ...ALL_STAGES.map((stage) => getDeals({ stage })),
    ])
    setContacts(contactList)
    setTeam(teamList)
    setDeals(dealLists.flat())
    const channels: Record<string, ChannelKind> = {}
    for (const conversation of conversationList) {
      channels[conversation.id] = conversation.channelType
    }
    setConversationChannels(channels)
    const overdue = new Set<string>()
    const now = Date.now()
    for (const task of pendingTasks) {
      if (task.dealId && new Date(task.dueAt).getTime() < now) {
        overdue.add(task.dealId)
      }
    }
    setOverdueDealIds(overdue)
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setProductLocked(false)
    load()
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
            setError(caught instanceof ApiError ? caught.message : 'No se pudo cargar el pipeline.')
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
  }, [load])

  useEffect(() => {
    function onDocClick(event: MouseEvent) {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuDealId(null)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  useEffect(() => {
    if (!highlightedDealId || loading) {
      return
    }
    setSelectedDealId(highlightedDealId)
    document.getElementById(`deal-${highlightedDealId}`)?.scrollIntoView({ block: 'center' })
  }, [highlightedDealId, loading, deals])

  const openDeals = useMemo(
    () => deals.filter((deal) => OPEN_STAGES.includes(deal.stage)),
    [deals],
  )
  const openTotal = openDeals.reduce((sum, deal) => sum + deal.value, 0)
  const opportunityLabel = openDeals.length === 1 ? 'oportunidad abierta' : 'oportunidades abiertas'

  const wonThisMonth = deals.filter((deal) => deal.stage === 'won' && isThisMonth(deal.closedAt))
  const lostDeals = deals.filter((deal) => deal.stage === 'lost')
  const wonMonthTotal = wonThisMonth.reduce((sum, deal) => sum + deal.value, 0)

  const selectedDeal = selectedDealId
    ? deals.find((deal) => deal.id === selectedDealId) ?? null
    : null

  async function moveDeal(deal: Deal, stage: DealStage, options?: { silent?: boolean }) {
    if (stage === deal.stage) {
      return
    }
    const previous = deal
    setDeals((current) =>
      current.map((item) =>
        item.id === deal.id
          ? {
              ...item,
              stage,
              closedAt:
                stage === 'won' || stage === 'lost'
                  ? item.closedAt ?? new Date().toISOString()
                  : null,
            }
          : item,
      ),
    )
    try {
      const updated = await updateDeal(deal.id, { stage })
      setDeals((current) => current.map((item) => (item.id === updated.id ? updated : item)))
      if (!options?.silent) {
        toast.success(`Oportunidad movida a ${STAGE_LABEL[stage]}.`)
      }
    } catch (caught) {
      setDeals((current) => current.map((item) => (item.id === previous.id ? previous : item)))
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo mover la oportunidad.')
    }
  }

  async function handleDelete(deal: Deal) {
    setMenuDealId(null)
    const accepted = await confirm({
      title: 'Borrar oportunidad',
      message: `¿Borrar la oportunidad “${deal.title}”?`,
      confirmLabel: 'Borrar oportunidad',
      tone: 'danger',
    })
    if (!accepted) {
      return
    }
    try {
      await deleteDeal(deal.id)
      setDeals((current) => current.filter((item) => item.id !== deal.id))
      if (selectedDealId === deal.id) {
        setSelectedDealId(null)
      }
      toast.success(`Oportunidad borrada: ${deal.title}`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo borrar la oportunidad.')
    }
  }

  function onDragStart(event: DragEvent<HTMLElement>, deal: Deal) {
    dragOrigin.current = { id: deal.id, stage: deal.stage }
    setDraggingId(deal.id)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', deal.id)
  }

  function onDragEnd() {
    setDraggingId(null)
    setDropStage(null)
    dragOrigin.current = null
  }

  function onDragOverColumn(event: DragEvent<HTMLElement>, stage: DealStage) {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDropStage(stage)
  }

  async function onDropColumn(event: DragEvent<HTMLElement>, stage: DealStage) {
    event.preventDefault()
    const dealId = event.dataTransfer.getData('text/plain') || draggingId
    setDropStage(null)
    setDraggingId(null)
    if (!dealId) {
      return
    }
    const deal = deals.find((item) => item.id === dealId)
    if (!deal) {
      return
    }
    await moveDeal(deal, stage)
  }

  function renderCard(deal: Deal) {
    const contactName = contactDisplayName(deal.contact, deal.contact.channelType)
    const channel = deal.conversationId ? conversationChannels[deal.conversationId] : undefined
    const menuOpen = menuDealId === deal.id
    return (
      <article
        key={deal.id}
        id={`deal-${deal.id}`}
        className={`deal${selectedDealId === deal.id ? ' sel' : ''}${draggingId === deal.id ? ' is-dragging' : ''}`}
        draggable
        onDragStart={(event) => onDragStart(event, deal)}
        onDragEnd={onDragEnd}
        onClick={() => setSelectedDealId(deal.id)}
      >
        <div className="deal-top">
          {channel ? <span className={channelTagClass(channel)}>{CHANNEL_LABEL[channel]}</span> : <span />}
          <div className="deal-menu" ref={menuOpen ? menuRef : undefined}>
            <button
              type="button"
              className="deal-menu-btn"
              aria-label="Acciones de la oportunidad"
              aria-expanded={menuOpen}
              onClick={(event) => {
                event.stopPropagation()
                setMenuDealId((current) => (current === deal.id ? null : deal.id))
              }}
            >
              ⋯
            </button>
            {menuOpen ? (
              <div className="deal-menu-pop" role="menu" onClick={(event) => event.stopPropagation()}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuDealId(null)
                    setMoveDealId(deal.id)
                  }}
                >
                  Mover a…
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuDealId(null)
                    setTaskDealId(deal.id)
                  }}
                >
                  Agregar tarea
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuDealId(null)
                    setSelectedDealId(deal.id)
                  }}
                >
                  Ver historial
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="is-danger"
                  onClick={() => void handleDelete(deal)}
                >
                  Borrar
                </button>
              </div>
            ) : null}
          </div>
        </div>
        <div className="amt num">{formatMoney(deal.value)}</div>
        <div className="deal-title">{deal.title}</div>
        <div className="deal-foot">
          <InitialsAvatar name={contactName} seed={deal.contact.id} size="sm" />
          <span>{contactName}</span>
          {overdueDealIds.has(deal.id) ? (
            <span className="deal-overdue" title="Tiene tareas vencidas" aria-label="Tiene tareas vencidas">
              !
            </span>
          ) : null}
        </div>
      </article>
    )
  }

  const closedList =
    closedPanel === 'won'
      ? deals.filter((deal) => deal.stage === 'won')
      : closedPanel === 'lost'
        ? lostDeals
        : []

  if (productLocked) {
    return (
      <div className="pipeline-page page-enter">
        <header className="inbox-head">
          <div>
            <p className="eyebrow">Operación diaria</p>
            <h1 className="h1">Ventas</h1>
          </div>
        </header>
        <ProductAccessBlocked productName="Kora CRM" />
      </div>
    )
  }

  return (
    <div className="pipeline-page page-enter">
      <header className="inbox-head">
        <div>
          <p className="eyebrow">Operación diaria</p>
          <h1 className="h1">Ventas</h1>
          <p className="muted pipe-summary">
            {openDeals.length} {opportunityLabel} · {formatMoney(openTotal)}
          </p>
        </div>
        <div className="pipe-head-actions">
          <div className="pipe-closed-stats">
            <button type="button" className="pipe-stat" onClick={() => setClosedPanel('won')}>
              <span className="eyebrow">Ganados este mes</span>
              <strong>
                {wonThisMonth.length} · {formatCompact(wonMonthTotal)}
              </strong>
            </button>
            <button type="button" className="pipe-stat" onClick={() => setClosedPanel('lost')}>
              <span className="eyebrow">Perdidos</span>
              <strong>{lostDeals.length}</strong>
            </button>
          </div>
          <button type="button" className="btn btn-ink" onClick={() => setShowForm((open) => !open)}>
            {showForm ? (
              'Cerrar formulario'
            ) : (
              <>
                Nueva oportunidad <span className="arrow">↗</span>
              </>
            )}
          </button>
        </div>
      </header>

      {showForm ? (
        <section className="card pipeline-form-panel">
          {contacts.length === 0 ? (
            <p className="muted">
              Todavía no hay contactos. Aparecen cuando entra un mensaje por WhatsApp o email.
            </p>
          ) : null}
          <DealForm
            contacts={contacts}
            onCreated={(deal) => {
              setDeals((current) => [deal, ...current.filter((item) => item.id !== deal.id)])
              setShowForm(false)
            }}
            onCancel={() => setShowForm(false)}
          />
        </section>
      ) : null}

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="board board-open">
        {OPEN_STAGES.map((stage) => {
          const column = deals.filter((deal) => deal.stage === stage)
          const columnTotal = column.reduce((sum, deal) => sum + deal.value, 0)
          return (
            <section
              key={stage}
              className={`col${dropStage === stage ? ' is-drop' : ''}`}
              aria-label={STAGE_LABEL[stage]}
              onDragOver={(event) => onDragOverColumn(event, stage)}
              onDragLeave={() => setDropStage((current) => (current === stage ? null : current))}
              onDrop={(event) => void onDropColumn(event, stage)}
            >
              <header className="col-h">
                <span className="h3">{STAGE_LABEL[stage]}</span>
                <span className="sum">
                  {column.length} · {formatCompact(columnTotal)}
                </span>
              </header>
              {loading ? <div className="skeleton skeleton-deal" aria-hidden="true" /> : null}
              {column.map((deal) => renderCard(deal))}
            </section>
          )
        })}
      </div>

      {selectedDeal ? (
        <DealDrawer
          deal={selectedDeal}
          team={team}
          onClose={() => setSelectedDealId(null)}
          onUpdated={(updated) => {
            setDeals((current) => current.map((item) => (item.id === updated.id ? updated : item)))
          }}
        />
      ) : null}

      <Modal
        open={taskDealId !== null}
        title="Agregar tarea"
        onClose={() => setTaskDealId(null)}
      >
        {taskDealId ? (
          <FollowUpTaskForm
            dealId={taskDealId}
            defaultTitle={`Seguimiento: ${deals.find((deal) => deal.id === taskDealId)?.title ?? ''}`}
            submitLabel="Agregar tarea"
            onCreated={() => {
              setTaskDealId(null)
              void load().catch(() => undefined)
            }}
            onCancel={() => setTaskDealId(null)}
          />
        ) : null}
      </Modal>

      <Modal
        open={moveDealId !== null}
        title="Mover a…"
        onClose={() => setMoveDealId(null)}
      >
        {moveDealId ? (
          <div className="deal-move-options">
            {ALL_STAGES.map((stage) => {
              const deal = deals.find((item) => item.id === moveDealId)
              if (!deal) {
                return null
              }
              return (
                <button
                  key={stage}
                  type="button"
                  className="btn btn-ghost"
                  disabled={deal.stage === stage}
                  onClick={() => {
                    setMoveDealId(null)
                    void moveDeal(deal, stage)
                  }}
                >
                  {STAGE_LABEL[stage]}
                </button>
              )
            })}
          </div>
        ) : null}
      </Modal>

      <Modal
        open={closedPanel !== null}
        title={closedPanel === 'won' ? 'Oportunidades ganadas' : 'Oportunidades perdidas'}
        onClose={() => setClosedPanel(null)}
        panelClassName="closed-deals-modal"
      >
        {closedList.length === 0 ? (
          <p className="muted">No hay oportunidades en esta lista.</p>
        ) : (
          <ul className="closed-deals-list">
            {closedList.map((deal) => {
              const contactName = contactDisplayName(deal.contact, deal.contact.channelType)
              return (
                <li key={deal.id}>
                  <div>
                    <strong>{deal.title}</strong>
                    <span className="muted">
                      {formatMoney(deal.value)} · {contactName}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      void moveDeal(deal, 'negotiation').then(() => {
                        setClosedPanel(null)
                        setSelectedDealId(deal.id)
                      })
                    }}
                  >
                    Reabrir
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </Modal>
    </div>
  )
}
