import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useToast } from '../context/ToastContext.tsx'
import {
  ApiError,
  createTag,
  getContact,
  getTags,
  setContactTags,
  updateContact,
  type ContactDetail,
  type ContactListItem,
  type Tag,
} from '../lib/api.ts'
import { contactDisplayName, formatPhone } from '../lib/contactLabel.ts'
import { CHANNEL_LABEL, ChannelIcon } from './ChannelIcon.tsx'
import { InitialsAvatar } from './InitialsAvatar.tsx'
import { ListSkeleton } from './Skeleton.tsx'
import { TagChip } from './TagChip.tsx'

const CONV_STATUS_LABEL: Record<string, string> = {
  bot: 'Con IA',
  needs_human: 'Intervención',
  human: 'Con una persona',
  closed: 'Cerrada',
}

const STAGE_LABEL: Record<string, string> = {
  new: 'Nuevo',
  qualifying: 'En conversación',
  proposal: 'Presupuesto enviado',
  negotiation: 'Negociando',
  won: 'Ganado',
  lost: 'Perdido',
}

const APPT_STATUS_LABEL: Record<string, string> = {
  scheduled: 'Agendado',
  completed: 'Completado',
  cancelled: 'Cancelado',
}

const ORDER_STATUS_LABEL: Record<string, string> = {
  pending_payment: 'Pendiente de pago',
  paid: 'Pagado',
  preparing: 'Preparando',
  shipped: 'Enviado',
  ready_for_pickup: 'Listo para retirar',
  delivered: 'Entregado',
  cancelled: 'Cancelado',
}

const money = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
})

function formatWhen(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('es-AR')
}

function formatDealValue(cents: number): string {
  return money.format(cents / 100)
}

function formatOrderTotal(total: string, currency: string): string {
  const amount = Number(total)
  if (!Number.isFinite(amount)) return total
  try {
    return new Intl.NumberFormat('es-AR', {
      style: 'currency',
      currency: currency || 'ARS',
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }).format(amount)
  } catch {
    return `${total} ${currency}`
  }
}

type SectionId = 'datos' | 'etiquetas' | 'conversaciones' | 'ventas' | 'turnos' | 'tareas' | 'pedidos'

interface ContactCardProps {
  contactId: string
  variant: 'page' | 'panel'
  onChanged?: (contact: ContactListItem) => void
}

function SectionShell({
  id,
  title,
  count,
  collapsible,
  defaultOpen,
  children,
}: {
  id: SectionId
  title: string
  count?: number
  collapsible: boolean
  defaultOpen: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const label =
    typeof count === 'number' ? (
      <>
        {title} <span className="contact-card-count">{count}</span>
      </>
    ) : (
      title
    )

  if (!collapsible) {
    return (
      <section className="contact-card-section" data-section={id}>
        <h3 className="contact-card-section-h">{label}</h3>
        {children}
      </section>
    )
  }

  return (
    <details
      className="contact-card-section"
      data-section={id}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="contact-card-section-h">{label}</summary>
      <div className="contact-card-section-body">{children}</div>
    </details>
  )
}

export function ContactCard({ contactId, variant, onChanged }: ContactCardProps) {
  const toast = useToast()
  const [contact, setContact] = useState<ContactDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  const [editing, setEditing] = useState(false)
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [duplicateContactId, setDuplicateContactId] = useState<string | null>(null)

  const [tenantTags, setTenantTags] = useState<Tag[]>([])
  const [creatingTag, setCreatingTag] = useState(false)
  const [newTagName, setNewTagName] = useState('')
  const [newTagColor, setNewTagColor] = useState('#6366f1')
  const [tagError, setTagError] = useState<string | null>(null)
  const [savingTags, setSavingTags] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setNotFound(false)
    setEditing(false)
    setEditError(null)
    setDuplicateContactId(null)
    getContact(contactId)
      .then((data) => {
        if (cancelled) return
        setContact(data)
        setName(data.name)
        setPhone(data.phone ?? '')
        setEmail(data.email ?? '')
        setNotes(data.notes ?? '')
      })
      .catch((caught: unknown) => {
        if (cancelled) return
        setContact(null)
        if (caught instanceof ApiError && caught.status === 404) {
          setNotFound(true)
          setError(null)
        } else {
          setNotFound(false)
          setError(caught instanceof ApiError ? caught.message : 'No se pudo cargar el contacto.')
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [contactId, reloadKey])

  useEffect(() => {
    let cancelled = false
    getTags()
      .then((data) => {
        if (!cancelled) setTenantTags(data)
      })
      .catch(() => {
        // Opcional para el selector.
      })
    return () => {
      cancelled = true
    }
  }, [])

  function applyListItem(updated: ContactListItem, nextNotes?: string | null) {
    setContact((current) =>
      current
        ? {
            ...current,
            ...updated,
            notes: nextNotes !== undefined ? nextNotes : current.notes,
            tags: updated.tags,
          }
        : current,
    )
    onChanged?.(updated)
  }

  function startEdit() {
    if (!contact) return
    setName(contact.name)
    setPhone(contact.phone ?? '')
    setEmail(contact.email ?? '')
    setNotes(contact.notes ?? '')
    setEditError(null)
    setDuplicateContactId(null)
    setEditing(true)
  }

  function cancelEdit() {
    if (!contact) return
    setName(contact.name)
    setPhone(contact.phone ?? '')
    setEmail(contact.email ?? '')
    setNotes(contact.notes ?? '')
    setEditError(null)
    setDuplicateContactId(null)
    setEditing(false)
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault()
    if (!contact) return
    const trimmedName = name.trim()
    if (!trimmedName) {
      setEditError('El nombre es obligatorio.')
      return
    }
    setSaving(true)
    setEditError(null)
    setDuplicateContactId(null)
    try {
      const nextNotes = notes.trim() ? notes.trim() : null
      const updated = await updateContact(contact.id, {
        name: trimmedName,
        phone: phone.trim(),
        email: email.trim(),
        notes: nextNotes,
      })
      applyListItem(updated, nextNotes)
      setEditing(false)
      toast.success('Contacto actualizado.')
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409 && caught.code === 'contact_exists') {
        const otherId = caught.body?.contactId
        setDuplicateContactId(typeof otherId === 'string' ? otherId : null)
        setEditError('Ya hay un contacto con ese teléfono o email')
      } else {
        setEditError(caught instanceof ApiError ? caught.message : 'No se pudo guardar el contacto.')
      }
    } finally {
      setSaving(false)
    }
  }

  async function replaceTags(tagIds: string[], successMessage: string) {
    if (!contact) return
    setSavingTags(true)
    setTagError(null)
    try {
      const updated = await setContactTags(contact.id, tagIds)
      applyListItem(updated)
      toast.success(successMessage)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudieron actualizar las etiquetas.')
    } finally {
      setSavingTags(false)
    }
  }

  async function handleCreateTag(event: FormEvent) {
    event.preventDefault()
    if (!contact) return
    const trimmed = newTagName.trim()
    if (!trimmed) {
      setTagError('El nombre de la etiqueta no puede estar vacío.')
      return
    }
    setSavingTags(true)
    setTagError(null)
    try {
      const tag = await createTag({ name: trimmed, color: newTagColor })
      setTenantTags((current) =>
        [...current.filter((item) => item.id !== tag.id), tag].sort((a, b) =>
          a.name.localeCompare(b.name, 'es'),
        ),
      )
      const currentIds = contact.tags.map((item) => item.id)
      const updated = await setContactTags(contact.id, [...currentIds, tag.id])
      applyListItem(updated)
      setCreatingTag(false)
      setNewTagName('')
      setNewTagColor('#6366f1')
      toast.success(`Etiqueta creada: ${tag.name}`)
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'No se pudo crear la etiqueta.'
      setTagError(message === 'tag_already_exists' ? 'Ya existe una etiqueta con ese nombre.' : message)
    } finally {
      setSavingTags(false)
    }
  }

  if (loading) {
    return (
      <div className={`contact-card contact-card-${variant}`}>
        <ListSkeleton rows={variant === 'panel' ? 4 : 6} />
      </div>
    )
  }

  if (notFound) {
    return (
      <div className={`contact-card contact-card-${variant}`}>
        <p className="muted">Contacto no encontrado</p>
      </div>
    )
  }

  if (error || !contact) {
    return (
      <div className={`contact-card contact-card-${variant}`}>
        <p className="form-error" role="alert">
          {error ?? 'No se pudo cargar el contacto.'}
        </p>
        <button type="button" className="btn btn-ink btn-sm" onClick={() => setReloadKey((key) => key + 1)}>
          Reintentar
        </button>
      </div>
    )
  }

  const collapsible = variant === 'panel'
  const contactTags = contact.tags
  const appliedTagIds = new Set(contactTags.map((tag) => tag.id))
  const availableTags = tenantTags.filter((tag) => !appliedTagIds.has(tag.id))

  const datosBlock = (
    <SectionShell id="datos" title="Datos" collapsible={collapsible} defaultOpen>
      {editing ? (
        <form className="contact-card-form" onSubmit={(event) => void handleSave(event)}>
          <label className="field">
            <span>Nombre</span>
            <div className="control">
              <input
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                autoComplete="name"
              />
            </div>
          </label>
          <label className="field">
            <span>Teléfono</span>
            <div className="control">
              <input
                type="tel"
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
                autoComplete="tel"
              />
            </div>
          </label>
          <label className="field">
            <span>Email</span>
            <div className="control">
              <input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="email"
              />
            </div>
          </label>
          <label className="field">
            <span>Notas</span>
            <textarea
              className="textarea"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              rows={3}
            />
          </label>
          {editError ? (
            <p className="form-error" role="alert">
              {editError}
              {duplicateContactId ? (
                <>
                  {' '}
                  <Link className="table-link" to={`/contactos/${duplicateContactId}`}>
                    Ver contacto
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
          <div className="contact-card-actions">
            <button type="submit" className="btn btn-ink btn-sm" disabled={saving}>
              {saving ? 'Guardando…' : 'Guardar'}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={cancelEdit} disabled={saving}>
              Cancelar
            </button>
          </div>
        </form>
      ) : (
        <div className="contact-card-fields">
          <div>
            <span className="eyebrow">Teléfono</span>
            <p>{contact.phone ? formatPhone(contact.phone) : '—'}</p>
          </div>
          <div>
            <span className="eyebrow">Email</span>
            <p>{contact.email || '—'}</p>
          </div>
          <div>
            <span className="eyebrow">Notas</span>
            <p className={contact.notes ? undefined : 'muted'}>{contact.notes || 'Sin notas'}</p>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={startEdit}>
            Editar
          </button>
        </div>
      )}
    </SectionShell>
  )

  const etiquetasBlock = (
    <SectionShell id="etiquetas" title="Etiquetas" collapsible={collapsible} defaultOpen>
      <div className="contact-card-tags">
        {contactTags.map((tag) => (
          <TagChip
            key={tag.id}
            name={tag.name}
            color={tag.color}
            onRemove={
              savingTags
                ? undefined
                : () => {
                    void replaceTags(
                      contactTags.filter((item) => item.id !== tag.id).map((item) => item.id),
                      `Etiqueta quitada: ${tag.name}`,
                    )
                  }
            }
          />
        ))}
        {contactTags.length === 0 ? <span className="muted">Sin etiquetas</span> : null}
      </div>
      <label className="field" htmlFor={`contact-tag-${contact.id}`}>
        <span>Agregar etiqueta</span>
        <div className="control select">
          <select
            id={`contact-tag-${contact.id}`}
            value=""
            disabled={savingTags}
            onChange={(event) => {
              const value = event.target.value
              if (value === '__new__') {
                setCreatingTag(true)
                setTagError(null)
                return
              }
              if (value) {
                void replaceTags([...contactTags.map((tag) => tag.id), value], 'Etiqueta agregada.')
              }
            }}
          >
            <option value="">Agregar etiqueta</option>
            {availableTags.map((tag) => (
              <option key={tag.id} value={tag.id}>
                {tag.name}
              </option>
            ))}
            <option value="__new__">Crear etiqueta nueva</option>
          </select>
        </div>
      </label>
      {creatingTag ? (
        <form className="contact-card-form" onSubmit={(event) => void handleCreateTag(event)}>
          <label className="field">
            <span>Nombre</span>
            <div className="control">
              <input
                type="text"
                value={newTagName}
                maxLength={40}
                onChange={(event) => setNewTagName(event.target.value)}
                required
              />
            </div>
          </label>
          <label className="field">
            <span>Color</span>
            <div className="control">
              <input
                type="color"
                value={newTagColor}
                onChange={(event) => setNewTagColor(event.target.value)}
              />
            </div>
          </label>
          <div className="contact-card-actions">
            <button className="btn btn-ink btn-sm" type="submit" disabled={savingTags}>
              {savingTags ? 'Guardando…' : 'Crear etiqueta'}
            </button>
            <button
              className="btn btn-ghost btn-sm"
              type="button"
              onClick={() => setCreatingTag(false)}
              disabled={savingTags}
            >
              Cancelar
            </button>
          </div>
        </form>
      ) : null}
      {tagError ? (
        <p className="form-error" role="alert">
          {tagError}
        </p>
      ) : null}
    </SectionShell>
  )

  const historyBlocks = (
    <>
      <SectionShell
        id="conversaciones"
        title="Conversaciones"
        count={contact.conversations.length}
        collapsible={collapsible}
        defaultOpen={false}
      >
        {contact.conversations.length === 0 ? (
          <p className="muted">Sin conversaciones</p>
        ) : (
          <ul className="contact-card-list">
            {contact.conversations.map((row) => (
              <li key={row.id}>
                <Link className="table-link" to={`/bandeja?conversation=${row.id}`}>
                  {CHANNEL_LABEL[row.channelType] ?? row.channelType}
                </Link>
                <span className="muted">
                  {CONV_STATUS_LABEL[row.status] ?? row.status}
                  {row.lastMessageAt ? ` · ${formatWhen(row.lastMessageAt)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SectionShell>

      <SectionShell
        id="ventas"
        title="Ventas"
        count={contact.deals.length}
        collapsible={collapsible}
        defaultOpen={false}
      >
        {contact.deals.length === 0 ? (
          <p className="muted">Sin oportunidades</p>
        ) : (
          <ul className="contact-card-list">
            {contact.deals.map((deal) => (
              <li key={deal.id}>
                <Link className="table-link" to={`/pipeline?deal=${deal.id}`}>
                  {deal.title}
                </Link>
                <span className="muted">
                  {STAGE_LABEL[deal.stage] ?? deal.stage} · {formatDealValue(deal.value)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SectionShell>

      <SectionShell
        id="turnos"
        title="Turnos"
        count={contact.appointments.length}
        collapsible={collapsible}
        defaultOpen={false}
      >
        {contact.appointments.length === 0 ? (
          <p className="muted">Sin turnos</p>
        ) : (
          <ul className="contact-card-list">
            {contact.appointments.map((appt) => (
              <li key={appt.id}>
                <span>{appt.title}</span>
                <span className="muted">
                  {APPT_STATUS_LABEL[appt.status] ?? appt.status} · {formatWhen(appt.scheduledAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SectionShell>

      <SectionShell
        id="tareas"
        title="Tareas abiertas"
        count={contact.tasks.length}
        collapsible={collapsible}
        defaultOpen={false}
      >
        {contact.tasks.length === 0 ? (
          <p className="muted">Sin tareas abiertas</p>
        ) : (
          <ul className="contact-card-list">
            {contact.tasks.map((task) => (
              <li key={task.id}>
                {task.conversationId ? (
                  <Link className="table-link" to={`/bandeja?conversation=${task.conversationId}`}>
                    {task.title}
                  </Link>
                ) : task.dealId ? (
                  <Link className="table-link" to={`/pipeline?deal=${task.dealId}`}>
                    {task.title}
                  </Link>
                ) : (
                  <span>{task.title}</span>
                )}
                <span className="muted">Vence {formatWhen(task.dueAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </SectionShell>

      {contact.orders.length > 0 ? (
        <SectionShell
          id="pedidos"
          title="Pedidos"
          count={contact.orders.length}
          collapsible={collapsible}
          defaultOpen={false}
        >
          <ul className="contact-card-list">
            {contact.orders.map((order) => (
              <li key={order.id}>
                <Link className="table-link" to={`/tienda/pedidos/${order.id}`}>
                  Pedido #{order.number}
                </Link>
                <span className="muted">
                  {ORDER_STATUS_LABEL[order.status] ?? order.status} ·{' '}
                  {formatOrderTotal(order.total, order.currency)} · {formatWhen(order.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        </SectionShell>
      ) : null}
    </>
  )

  return (
    <div className={`contact-card contact-card-${variant}`}>
      <header className="contact-card-head">
        <div className="av-wrap">
          <InitialsAvatar name={contactDisplayName(contact, contact.channelType)} seed={contact.id} size={variant === 'panel' ? 'md' : 'lg'} />
          {contact.channelType ? <ChannelIcon channel={contact.channelType} /> : null}
        </div>
        <div>
          <h2 className="h2">{contactDisplayName(contact, contact.channelType)}</h2>
          <p className="muted">
            {contact.channelType ? CHANNEL_LABEL[contact.channelType] : 'Cargado a mano'}
          </p>
        </div>
      </header>

      {variant === 'panel' ? (
        <Link className="table-link contact-card-full-link" to={`/contactos/${contact.id}`}>
          Ver ficha completa
        </Link>
      ) : null}

      {variant === 'page' ? (
        <div className="contact-card-grid">
          <div className="contact-card-main">
            {datosBlock}
            {etiquetasBlock}
          </div>
          <div className="contact-card-history">{historyBlocks}</div>
        </div>
      ) : (
        <>
          {datosBlock}
          {etiquetasBlock}
          {historyBlocks}
        </>
      )}
    </div>
  )
}
