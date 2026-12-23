import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useToast } from '../context/ToastContext.tsx'
import {
  ApiError,
  getContactDuplicates,
  getContactHistory,
  linkContacts,
  searchContacts,
  unlinkContact,
  type ContactDetail,
  type ContactDuplicate,
  type ContactHistory as History,
  type ContactHistoryItem,
  type ContactListItem,
} from '../lib/api.ts'
import { contactDisplayName } from '../lib/contactLabel.ts'
import { QUOTE_STATUS_LABEL, QUOTE_STATUS_TAG, formatCents } from '../lib/quoteText.ts'
import { CHANNEL_LABEL, ChannelIcon } from './ChannelIcon.tsx'

const CONVERSATION_STATUS: Record<string, string> = {
  bot: 'la atendió la IA',
  needs_human: 'esperando a una persona',
  human: 'con una persona',
  closed: 'cerrada',
}

const APPOINTMENT_STATUS: Record<string, string> = {
  scheduled: 'agendado',
  completed: 'completado',
  cancelled: 'cancelado',
}

function shortDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('es-AR', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'America/Argentina/Cordoba',
  })
}

function channelText(type: string | null, name: string): string {
  const label = type ? (CHANNEL_LABEL[type as keyof typeof CHANNEL_LABEL] ?? type) : 'Cargado a mano'
  return name ? `${label} ${name}` : label
}

function HistoryRow({ item }: { item: ContactHistoryItem }) {
  switch (item.type) {
    case 'conversation':
      return (
        <>
          <span className="history-kind">
            <ChannelIcon channel={item.channelType} />
          </span>
          <div className="history-body">
            <Link className="table-link" to={`/bandeja?conversation=${item.id}`}>
              Consulta por {channelText(item.channelType, item.channelName)}
            </Link>
            {item.firstMessage ? <p className="history-quote">“{item.firstMessage}”</p> : null}
            <span className="muted">
              {item.messageCount} mensajes · {CONVERSATION_STATUS[item.status] ?? item.status}
            </span>
          </div>
        </>
      )
    case 'quote':
      return (
        <>
          <span className="history-kind history-kind-quote" aria-hidden="true">
            $
          </span>
          <div className="history-body">
            <Link className="table-link" to={`/presupuestos?quote=${item.id}`}>
              Presupuesto N.º {item.number} · {formatCents(item.total)}
            </Link>
            {item.itemsSummary ? <p className="history-quote">{item.itemsSummary}</p> : null}
            <span className={QUOTE_STATUS_TAG[item.status]}>{QUOTE_STATUS_LABEL[item.status]}</span>
          </div>
        </>
      )
    case 'won':
    case 'lost':
      return (
        <>
          <span className={`history-kind ${item.type === 'won' ? 'history-kind-won' : ''}`} aria-hidden="true">
            {item.type === 'won' ? '✓' : '×'}
          </span>
          <div className="history-body">
            <Link className="table-link" to={`/pipeline?deal=${item.id}`}>
              {item.type === 'won' ? 'Compró' : 'No compró'}: {item.title}
            </Link>
            {item.value > 0 ? <span className="muted">{formatCents(item.value)}</span> : null}
          </div>
        </>
      )
    case 'appointment':
      return (
        <>
          <span className="history-kind" aria-hidden="true">
            ◷
          </span>
          <div className="history-body">
            <span>Turno: {item.title}</span>
            <span className="muted">{APPOINTMENT_STATUS[item.status] ?? item.status}</span>
          </div>
        </>
      )
    case 'order':
      return (
        <>
          <span className="history-kind history-kind-won" aria-hidden="true">
            ▣
          </span>
          <div className="history-body">
            <Link className="table-link" to={`/tienda/pedidos/${item.id}`}>
              Pedido #{item.number} · {formatCents(Math.round(item.total * 100))}
            </Link>
          </div>
        </>
      )
  }
}

interface ContactHistoryProps {
  contact: ContactDetail
  variant: 'page' | 'panel'
  /** Después de agrupar o separar, para recargar la ficha. */
  onLinksChanged: () => void
}

/** Resumen y línea de tiempo de la persona, por todos sus canales, y quiénes son "ella misma". */
export function ContactHistory({ contact, variant, onLinksChanged }: ContactHistoryProps) {
  const toast = useToast()
  const [history, setHistory] = useState<History | null>(null)
  const [duplicates, setDuplicates] = useState<ContactDuplicate[]>([])
  const [error, setError] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<ContactListItem[]>([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    setError(null)
    getContactHistory(contact.id)
      .then((data) => {
        if (!cancelled) setHistory(data)
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof ApiError ? caught.message : 'No se pudo cargar el historial.')
      })
    getContactDuplicates(contact.id)
      .then((data) => {
        if (!cancelled) setDuplicates(data)
      })
      .catch(() => {
        if (!cancelled) setDuplicates([])
      })
    return () => {
      cancelled = true
    }
  }, [contact.id, contact.linkedContacts.length, contact.primaryContact?.id])

  useEffect(() => {
    if (!searching || query.trim().length < 2) {
      setResults([])
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      searchContacts({ q: query.trim(), limit: 8 })
        .then((data) => {
          if (!cancelled) setResults(data.items.filter((row) => row.id !== contact.id))
        })
        .catch(() => undefined)
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [searching, query, contact.id])

  const run = useCallback(
    async (action: () => Promise<unknown>, done: string) => {
      setBusy(true)
      try {
        await action()
        toast.success(done)
        setSearching(false)
        setQuery('')
        onLinksChanged()
      } catch (caught) {
        toast.error(caught instanceof ApiError ? caught.message : 'No se pudo hacer el cambio.')
      } finally {
        setBusy(false)
      }
    },
    [onLinksChanged, toast],
  )

  const visible = history ? (showAll || variant === 'page' ? history.items : history.items.slice(0, 6)) : []
  const summary = history?.summary

  return (
    <section className="contact-history" aria-label="Historial del cliente">
      {contact.primaryContact ? (
        <p className="contact-history-note">
          Es la misma persona que{' '}
          <Link className="table-link" to={`/contactos/${contact.primaryContact.id}`}>
            {contact.primaryContact.name}
          </Link>
          .{' '}
          <button
            type="button"
            className="btn-link"
            disabled={busy}
            onClick={() => void run(() => unlinkContact(contact.id), 'Separado: ahora es un contacto aparte.')}
          >
            No es la misma, separar
          </button>
        </p>
      ) : null}

      {summary ? (
        <div className="contact-history-summary">
          <div>
            <span className="eyebrow">Compró</span>
            <strong>{summary.purchases.count > 0 ? formatCents(summary.purchases.total) : '—'}</strong>
            <span className="muted">
              {summary.purchases.count === 1 ? '1 compra' : `${summary.purchases.count} compras`}
            </span>
          </div>
          <div>
            <span className="eyebrow">Presupuestos abiertos</span>
            <strong>{summary.openQuotes.count}</strong>
            <span className="muted">{summary.openQuotes.count > 0 ? formatCents(summary.openQuotes.total) : 'Ninguno'}</span>
          </div>
          <div>
            <span className="eyebrow">Cliente desde</span>
            <strong>{shortDate(summary.firstContactAt)}</strong>
            <span className="muted">Último contacto {shortDate(summary.lastContactAt)}</span>
          </div>
        </div>
      ) : null}

      {contact.linkedContacts.length > 0 ? (
        <div className="contact-history-links">
          <span className="eyebrow">También escribe por</span>
          <ul>
            {contact.linkedContacts.map((linked) => (
              <li key={linked.id}>
                {linked.channelType ? <ChannelIcon channel={linked.channelType} /> : null}
                <span className="contact-history-name">
                  {channelText(linked.channelType, linked.channelName)}
                  <span className="muted"> · {linked.name}</span>
                </span>
                <button
                  type="button"
                  className="btn-link"
                  disabled={busy}
                  onClick={() => void run(() => unlinkContact(linked.id), 'Separado.')}
                >
                  Separar
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {duplicates.length > 0 ? (
        <div className="contact-history-dupes">
          <span className="eyebrow">¿Es la misma persona?</span>
          <ul>
            {duplicates.map((dupe) => (
              <li key={dupe.id}>
                {dupe.channelType ? <ChannelIcon channel={dupe.channelType} /> : null}
                <span className="contact-history-name">
                  {contactDisplayName({ name: dupe.name, externalId: dupe.phone ?? dupe.email }, dupe.channelType)}
                  <span className="muted"> · {channelText(dupe.channelType, dupe.channelName)}</span>
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  onClick={() => void run(() => linkContacts(contact.id, dupe.id), 'Agrupados: ahora ves todo junto.')}
                >
                  Agrupar
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {variant === 'page' && !contact.primaryContact ? (
        searching ? (
          <div className="contact-history-search">
            <input
              type="text"
              className="input"
              value={query}
              autoFocus
              placeholder="Buscá el otro contacto por nombre o teléfono"
              aria-label="Buscar contacto para agrupar"
              onChange={(event) => setQuery(event.target.value)}
            />
            <ul>
              {results.map((row) => (
                <li key={row.id}>
                  <span className="contact-history-name">
                    {contactDisplayName(row, row.channelType)}
                    <span className="muted"> · {row.channelType ? CHANNEL_LABEL[row.channelType] : 'Cargado a mano'}</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => void run(() => linkContacts(contact.id, row.id), 'Agrupados: ahora ves todo junto.')}
                  >
                    Agrupar
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" className="btn-link" onClick={() => setSearching(false)}>
              Cancelar
            </button>
          </div>
        ) : (
          <button type="button" className="btn-link contact-history-add" onClick={() => setSearching(true)}>
            Es la misma persona que otro contacto (por ejemplo, su usuario de Mercado Libre)
          </button>
        )
      ) : null}

      <h3 className="contact-card-section-h">Historial</h3>
      {error ? <p className="form-error">{error}</p> : null}
      {history && history.items.length === 0 ? <p className="muted">Todavía no hay nada con este cliente.</p> : null}
      <ol className="history-list">
        {visible.map((item) => (
          <li key={`${item.type}-${item.id}`} className="history-item">
            <time className="history-date" dateTime={item.at}>
              {shortDate(item.at)}
            </time>
            <HistoryRow item={item} />
          </li>
        ))}
      </ol>
      {history && !showAll && variant === 'panel' && history.items.length > visible.length ? (
        <button type="button" className="btn-link" onClick={() => setShowAll(true)}>
          Ver todo ({history.items.length})
        </button>
      ) : null}
    </section>
  )
}
