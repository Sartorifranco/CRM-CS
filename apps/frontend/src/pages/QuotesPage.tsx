import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Modal } from '../components/Modal.tsx'
import { ProductAccessBlocked } from '../components/ProductAccessBlocked.tsx'
import { QuoteEditor, type QuoteEditorTarget } from '../components/QuoteEditor.tsx'
import {
  ApiError,
  getQuoteSummary,
  isProductNotEnabledError,
  listQuotes,
  searchContacts,
  type ContactListItem,
  type Quote,
  type QuoteDisplayStatus,
  type QuoteSummary,
} from '../lib/api.ts'
import { contactDisplayName } from '../lib/contactLabel.ts'
import { QUOTE_STATUS_LABEL, QUOTE_STATUS_TAG, formatCents } from '../lib/quoteText.ts'

type Filter = 'all' | QuoteDisplayStatus

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'Todos' },
  { id: 'sent', label: 'Esperando respuesta' },
  { id: 'draft', label: 'Borradores' },
  { id: 'accepted', label: 'Aceptados' },
  { id: 'rejected', label: 'Rechazados' },
  { id: 'expired', label: 'Vencidos' },
]

const DAY_MS = 24 * 60 * 60 * 1000

function daysAgo(iso: string | null): string {
  if (!iso) return '—'
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / DAY_MS)
  if (days <= 0) return 'Hoy'
  if (days === 1) return 'Ayer'
  return `Hace ${days} días`
}

/** Elegir el cliente de un presupuesto nuevo. */
function ContactPicker({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (contact: ContactListItem) => void }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<ContactListItem[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    const timer = setTimeout(() => {
      searchContacts({ q: query.trim() || undefined, limit: 20 })
        .then((data) => {
          if (!cancelled) setResults(data.items)
        })
        .catch(() => {
          if (!cancelled) setResults([])
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, query])

  return (
    <Modal open={open} title="¿Para qué cliente?" onClose={onClose}>
      <label className="field">
        <span>Buscar por nombre, teléfono o email</span>
        <input
          type="text"
          className="input"
          value={query}
          autoFocus
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      {loading ? <p className="muted">Buscando…</p> : null}
      {!loading && results.length === 0 ? (
        <p className="muted">No hay contactos con ese dato. Crealo primero en Contactos.</p>
      ) : null}
      <ul className="quote-picker">
        {results.map((contact) => (
          <li key={contact.id}>
            <button type="button" onClick={() => onPick(contact)}>
              <strong>{contactDisplayName(contact, contact.channelType)}</strong>
              <span className="muted">{contact.phone ?? contact.email ?? ''}</span>
            </button>
          </li>
        ))}
      </ul>
    </Modal>
  )
}

export function QuotesPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const [filter, setFilter] = useState<Filter>('all')
  const [quotes, setQuotes] = useState<Quote[]>([])
  const [summary, setSummary] = useState<QuoteSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [productLocked, setProductLocked] = useState(false)
  const [picking, setPicking] = useState(false)
  const [newTarget, setNewTarget] = useState<QuoteEditorTarget | null>(null)

  const openId = searchParams.get('quote')
  const editorTarget = useMemo<QuoteEditorTarget | null>(
    () => (openId ? { quoteId: openId } : newTarget),
    [openId, newTarget],
  )

  const load = useCallback(async (current: Filter) => {
    setLoading(true)
    setError(null)
    try {
      const [rows, totals] = await Promise.all([
        listQuotes(current === 'all' ? {} : { status: current }),
        getQuoteSummary(),
      ])
      setQuotes(rows)
      setSummary(totals)
    } catch (caught) {
      if (isProductNotEnabledError(caught)) setProductLocked(true)
      else setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar los presupuestos.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(filter)
  }, [filter, load])

  const closeEditor = () => {
    setNewTarget(null)
    if (openId) {
      const next = new URLSearchParams(searchParams)
      next.delete('quote')
      setSearchParams(next, { replace: true })
    }
  }

  if (productLocked) {
    return (
      <div className="tasks-page page-enter">
        <h1 className="h1">Presupuestos</h1>
        <ProductAccessBlocked productName="Kora CRM" />
      </div>
    )
  }

  const acceptRate =
    summary && summary.sentThisMonth.count > 0
      ? Math.round((summary.acceptedThisMonth.count / summary.sentThisMonth.count) * 100)
      : null

  return (
    <div className="tasks-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Ventas</p>
          <h1 className="h1">Presupuestos</h1>
          <p className="muted">Armalos, mandalos por el chat y seguí cada uno hasta que te respondan.</p>
        </div>
        <button type="button" className="btn btn-ink btn-sm" onClick={() => setPicking(true)}>
          Nuevo presupuesto
        </button>
      </div>

      {summary ? (
        <section className="stats quote-stats" aria-label="Resumen de presupuestos">
          <button type="button" className="stat" onClick={() => setFilter('sent')}>
            <div className="eyebrow">Esperando respuesta</div>
            <div className="value num">{summary.open.count}</div>
            <div className="delta neutral">{formatCents(summary.open.total)}</div>
          </button>
          <button type="button" className={summary.waitingFollowUp > 0 ? 'stat stat-alert' : 'stat'} onClick={() => setFilter('sent')}>
            <div className="eyebrow">Para hacer seguimiento</div>
            <div className="value num">{summary.waitingFollowUp}</div>
            <div className="delta neutral">Enviados hace más de 2 días</div>
          </button>
          <button type="button" className="stat" onClick={() => setFilter('accepted')}>
            <div className="eyebrow">Aceptados este mes</div>
            <div className="value num">{summary.acceptedThisMonth.count}</div>
            <div className="delta neutral">
              {formatCents(summary.acceptedThisMonth.total)}
              {acceptRate !== null ? ` · ${acceptRate} % de los enviados` : ''}
            </div>
          </button>
          <button type="button" className="stat" onClick={() => setFilter('expired')}>
            <div className="eyebrow">Vencidos sin respuesta</div>
            <div className="value num">{summary.expired}</div>
            <div className="delta neutral">Mandá una versión nueva</div>
          </button>
        </section>
      ) : null}

      <div className="segmented conversation-filters" role="group" aria-label="Filtrar presupuestos">
        {FILTERS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={filter === item.id ? 'is-active' : ''}
            aria-pressed={filter === item.id}
            onClick={() => setFilter(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {loading ? <p className="muted">Cargando presupuestos…</p> : null}
      {!loading && quotes.length === 0 ? (
        <p className="muted">
          {filter === 'all' ? 'Todavía no hay presupuestos. Armá el primero con "Nuevo presupuesto" o desde una conversación.' : 'No hay presupuestos con este estado.'}
        </p>
      ) : null}

      {quotes.length > 0 ? (
        <div className="card table-wrap">
          <table className="table table-cards quote-list">
            <thead>
              <tr>
                <th>N.º</th>
                <th>Cliente</th>
                <th>Total</th>
                <th>Estado</th>
                <th>Enviado</th>
              </tr>
            </thead>
            <tbody>
              {quotes.map((quote) => (
                <tr
                  key={quote.id}
                  className="is-clickable"
                  tabIndex={0}
                  onClick={() => setSearchParams({ quote: quote.id })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') setSearchParams({ quote: quote.id })
                  }}
                >
                  <td data-label="N.º" className="num">{quote.number}</td>
                  <td data-label="Cliente">
                    {contactDisplayName(quote.contact, quote.contact.channelType)}
                    <span className="muted quote-deal"> · {quote.deal.title}</span>
                  </td>
                  <td data-label="Total" className="num">{formatCents(quote.total)}</td>
                  <td data-label="Estado">
                    <span className={QUOTE_STATUS_TAG[quote.displayStatus]}>{QUOTE_STATUS_LABEL[quote.displayStatus]}</span>
                  </td>
                  <td data-label="Enviado">{daysAgo(quote.sentAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <ContactPicker
        open={picking}
        onClose={() => setPicking(false)}
        onPick={(contact) => {
          setPicking(false)
          setNewTarget({ contactId: contact.id, contactName: contactDisplayName(contact, contact.channelType) })
        }}
      />
      <QuoteEditor target={editorTarget} onClose={closeEditor} onChanged={() => void load(filter)} />
    </div>
  )
}
