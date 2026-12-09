import { useCallback, useEffect, useMemo, useState } from 'react'
import { Modal } from './Modal.tsx'
import { useConfirm } from './ConfirmDialog.tsx'
import { useToast } from '../context/ToastContext.tsx'
import {
  ApiError,
  acceptQuote,
  createQuote,
  deleteQuote,
  duplicateQuote,
  getQuote,
  markQuoteSent,
  rejectQuote,
  sendConversationMessage,
  updateQuote,
  type Quote,
  type QuoteItem,
} from '../lib/api.ts'
import {
  QUOTE_STATUS_LABEL,
  QUOTE_STATUS_TAG,
  formatCents,
  formatQuantity,
  lineTotal,
  parseMoney,
  parseQuantity,
  publicQuoteUrl,
  quoteMessage,
  quoteTotals,
} from '../lib/quoteText.ts'

/** Fila en edición: se guardan los textos tal como los escribe la persona. */
interface Row {
  key: number
  description: string
  quantity: string
  price: string
}

let nextKey = 1
function emptyRow(): Row {
  return { key: nextKey++, description: '', quantity: '1', price: '' }
}

function toRows(items: QuoteItem[]): Row[] {
  if (items.length === 0) return [emptyRow()]
  return items.map((item) => ({
    key: nextKey++,
    description: item.description,
    quantity: formatQuantity(item.quantity),
    price: (item.unitPrice / 100).toLocaleString('es-AR', { maximumFractionDigits: 2 }),
  }))
}

/** Las filas completas como ítems; las vacías se ignoran. */
function readRows(rows: Row[]): { items: QuoteItem[]; invalid: boolean } {
  const items: QuoteItem[] = []
  let invalid = false
  for (const row of rows) {
    const blank = !row.description.trim() && !row.price.trim()
    if (blank) continue
    const quantity = parseQuantity(row.quantity)
    const unitPrice = parseMoney(row.price)
    if (!row.description.trim() || quantity === null || unitPrice === null) {
      invalid = true
      continue
    }
    items.push({ description: row.description.trim(), quantity, unitPrice })
  }
  return { items, invalid }
}

const DEFAULT_NOTES_KEY = 'crm.quotes.defaultNotes'

function readDefaultNotes(): string {
  try {
    return localStorage.getItem(DEFAULT_NOTES_KEY) ?? ''
  } catch {
    return ''
  }
}

function rememberNotes(notes: string): void {
  try {
    localStorage.setItem(DEFAULT_NOTES_KEY, notes)
  } catch {
    // Sin almacenamiento no pasa nada: solo no se recuerda.
  }
}

export interface QuoteEditorTarget {
  /** Presupuesto existente. */
  quoteId?: string
  /** O uno nuevo para este cliente / oportunidad. */
  contactId?: string
  contactName?: string | null
  dealId?: string
  conversationId?: string
}

interface QuoteEditorProps {
  target: QuoteEditorTarget | null
  onClose: () => void
  onChanged?: (quote: Quote | null) => void
  /** Desde la bandeja: manda por el chat abierto y actualiza la conversación. */
  sendToChat?: (conversationId: string, text: string) => Promise<boolean>
}

export function QuoteEditor({ target, onClose, onChanged, sendToChat }: QuoteEditorProps) {
  const toast = useToast()
  const confirm = useConfirm()
  const [quote, setQuote] = useState<Quote | null>(null)
  const [rows, setRows] = useState<Row[]>([emptyRow()])
  const [discount, setDiscount] = useState('0')
  const [notes, setNotes] = useState('')
  const [validDays, setValidDays] = useState('15')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rejecting, setRejecting] = useState(false)
  const [rejectReason, setRejectReason] = useState('')

  useEffect(() => {
    setError(null)
    setRejecting(false)
    setRejectReason('')
    if (!target) return
    if (!target.quoteId) {
      setQuote(null)
      setRows([emptyRow()])
      setDiscount('0')
      setNotes(readDefaultNotes())
      setValidDays('15')
      return
    }
    let cancelled = false
    setLoading(true)
    getQuote(target.quoteId)
      .then((data) => {
        if (cancelled) return
        setQuote(data)
        setRows(toRows(data.items))
        setDiscount(String(data.discountPercent))
        setNotes(data.notes)
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof ApiError ? caught.message : 'No se pudo abrir el presupuesto.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [target])

  const editable = !quote || quote.status === 'draft'
  const discountPercent = Math.min(100, Math.max(0, Math.round(Number(discount.replace(',', '.')) || 0)))
  const parsed = useMemo(() => readRows(rows), [rows])
  const totals = quoteTotals(editable ? parsed.items : (quote?.items ?? []), editable ? discountPercent : (quote?.discountPercent ?? 0))
  const conversationId = quote?.conversationId ?? target?.conversationId ?? null
  const contactName = quote?.contact.name ?? target?.contactName ?? null

  const updateRow = (key: number, patch: Partial<Row>) => {
    setRows((current) => {
      const next = current.map((row) => (row.key === key ? { ...row, ...patch } : row))
      // Siempre queda una fila vacía al final para seguir cargando.
      const last = next[next.length - 1]
      if (last && (last.description.trim() || last.price.trim())) next.push(emptyRow())
      return next
    })
  }

  const removeRow = (key: number) => {
    setRows((current) => {
      const next = current.filter((row) => row.key !== key)
      return next.length > 0 ? next : [emptyRow()]
    })
  }

  const fail = (caught: unknown, fallback: string) => {
    setError(caught instanceof ApiError ? caught.message : fallback)
  }

  /** Guarda el borrador (lo crea la primera vez) y devuelve cómo quedó. */
  const saveDraft = useCallback(async (): Promise<Quote | null> => {
    if (parsed.invalid) {
      setError('Revisá los ítems: cada uno necesita descripción, cantidad y precio.')
      return null
    }
    const body = {
      items: parsed.items,
      discountPercent,
      notes: notes.trim(),
      validDays: Math.min(365, Math.max(1, Math.round(Number(validDays) || 15))),
    }
    rememberNotes(notes.trim())
    const saved = quote
      ? await updateQuote(quote.id, body)
      : await createQuote({
          ...body,
          ...(target?.dealId ? { dealId: target.dealId } : { contactId: target?.contactId }),
          ...(target?.conversationId ? { conversationId: target.conversationId } : {}),
        })
    setQuote(saved)
    onChanged?.(saved)
    return saved
  }, [parsed, discountPercent, notes, validDays, quote, target, onChanged])

  const run = async (action: () => Promise<void>, fallback: string) => {
    setError(null)
    setBusy(true)
    try {
      await action()
    } catch (caught) {
      fail(caught, fallback)
    } finally {
      setBusy(false)
    }
  }

  const handleSave = () =>
    run(async () => {
      const saved = await saveDraft()
      if (saved) toast.success(`Presupuesto N.º ${saved.number} guardado.`)
    }, 'No se pudo guardar el presupuesto.')

  const handleSendChat = () =>
    run(async () => {
      if (!conversationId) return
      const saved = editable ? await saveDraft() : quote
      if (!saved) return
      if (saved.items.length === 0) {
        setError('Agregá al menos un ítem antes de enviarlo.')
        return
      }
      const text = quoteMessage(saved, {
        businessName: saved.businessName,
        contactName: saved.contact.name,
        link: publicQuoteUrl(saved.publicToken),
      })
      // Primero se marca como enviado (así el link ya funciona) y después sale el mensaje.
      const marked = await markQuoteSent(saved.id, 'chat')
      const ok = sendToChat
        ? await sendToChat(conversationId, text)
        : await sendConversationMessage(conversationId, text).then(
            () => true,
            (caught: unknown) => {
              fail(caught, 'No se pudo mandar por el chat.')
              return false
            },
          )
      setQuote(marked)
      onChanged?.(marked)
      if (ok) {
        toast.success(`Presupuesto N.º ${marked.number} enviado por el chat.`)
        onClose()
      } else {
        setError('Quedó guardado como enviado, pero el mensaje no salió. Copiá el texto y mandalo a mano.')
      }
    }, 'No se pudo enviar el presupuesto.')

  const handleCopy = () =>
    run(async () => {
      const saved = editable ? await saveDraft() : quote
      if (!saved) return
      if (saved.items.length === 0) {
        setError('Agregá al menos un ítem antes de enviarlo.')
        return
      }
      const marked = saved.status === 'draft' ? await markQuoteSent(saved.id, 'link') : saved
      const text = quoteMessage(marked, {
        businessName: marked.businessName,
        contactName: marked.contact.name,
        link: publicQuoteUrl(marked.publicToken),
      })
      await navigator.clipboard.writeText(text)
      setQuote(marked)
      onChanged?.(marked)
      toast.success('Copiado: pegalo en el chat o el mail que quieras.')
    }, 'No se pudo copiar.')

  const handleAccept = () =>
    run(async () => {
      if (!quote) return
      const updated = await acceptQuote(quote.id)
      setQuote(updated)
      onChanged?.(updated)
      toast.success('Presupuesto aceptado: la oportunidad pasó a ganada.')
    }, 'No se pudo marcar como aceptado.')

  const handleReject = () =>
    run(async () => {
      if (!quote) return
      const updated = await rejectQuote(quote.id, rejectReason.trim() || undefined)
      setQuote(updated)
      setRejecting(false)
      onChanged?.(updated)
      toast.success('Presupuesto marcado como rechazado.')
    }, 'No se pudo marcar como rechazado.')

  const handleDuplicate = () =>
    run(async () => {
      if (!quote) return
      const copy = await duplicateQuote(quote.id)
      setQuote(copy)
      setRows(toRows(copy.items))
      setDiscount(String(copy.discountPercent))
      setNotes(copy.notes)
      onChanged?.(copy)
      toast.success(`Nueva versión: N.º ${copy.number}. Cambiá lo que haga falta y mandala.`)
    }, 'No se pudo duplicar.')

  const handleDelete = async () => {
    if (!quote) return
    const accepted = await confirm({
      title: 'Borrar borrador',
      message: `¿Borrar el borrador N.º ${quote.number}?`,
      confirmLabel: 'Borrar',
      tone: 'danger',
    })
    if (!accepted) return
    await run(async () => {
      await deleteQuote(quote.id)
      onChanged?.(null)
      onClose()
    }, 'No se pudo borrar.')
  }

  const title = quote ? `Presupuesto N.º ${quote.number}` : 'Nuevo presupuesto'
  const items = editable ? parsed.items : (quote?.items ?? [])

  return (
    <Modal open={target !== null} title={title} onClose={onClose} panelClassName="quote-modal">
      {loading ? <p className="muted">Cargando…</p> : null}
      {!loading ? (
        <div className="quote-editor">
          <div className="quote-editor-head">
            <span className="muted">Para {contactName?.trim() || 'el cliente'}</span>
            {quote ? (
              <span className={QUOTE_STATUS_TAG[quote.displayStatus]}>{QUOTE_STATUS_LABEL[quote.displayStatus]}</span>
            ) : null}
          </div>

          {editable ? (
            <div className="quote-rows">
              <div className="quote-row quote-row-head" aria-hidden="true">
                <span>Descripción</span>
                <span>Cant.</span>
                <span>Precio unitario</span>
                <span />
              </div>
              {rows.map((row, index) => (
                <div key={row.key} className="quote-row">
                  <input
                    type="text"
                    className="input"
                    value={row.description}
                    placeholder={index === 0 ? 'Producto o servicio' : 'Otro ítem'}
                    aria-label="Descripción"
                    maxLength={500}
                    onChange={(event) => updateRow(row.key, { description: event.target.value })}
                  />
                  <input
                    type="text"
                    className="input"
                    inputMode="decimal"
                    value={row.quantity}
                    aria-label="Cantidad"
                    onChange={(event) => updateRow(row.key, { quantity: event.target.value })}
                  />
                  <input
                    type="text"
                    className="input"
                    inputMode="decimal"
                    value={row.price}
                    placeholder="$ 0"
                    aria-label="Precio unitario"
                    onChange={(event) => updateRow(row.key, { price: event.target.value })}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm quote-row-remove"
                    aria-label="Quitar ítem"
                    onClick={() => removeRow(row.key)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <table className="quote-table">
              <tbody>
                {items.map((item, index) => (
                  <tr key={index}>
                    <td>{item.description}</td>
                    <td className="num">
                      {formatQuantity(item.quantity)} × {formatCents(item.unitPrice)}
                    </td>
                    <td className="num">{formatCents(lineTotal(item))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div className="quote-totals">
            {editable ? (
              <label className="quote-discount">
                Descuento
                <input
                  type="text"
                  className="input"
                  inputMode="numeric"
                  value={discount}
                  aria-label="Descuento en porcentaje"
                  onChange={(event) => setDiscount(event.target.value)}
                />
                %
              </label>
            ) : null}
            {totals.discount > 0 ? (
              <span className="muted">
                Subtotal {formatCents(totals.subtotal)} · descuento −{formatCents(totals.discount)}
              </span>
            ) : null}
            <strong className="quote-total">Total {formatCents(totals.total)}</strong>
          </div>

          {editable ? (
            <>
              <label className="field">
                <span>Condiciones (forma de pago, entrega, garantía)</span>
                <textarea
                  className="input"
                  rows={3}
                  value={notes}
                  maxLength={5000}
                  placeholder="Ej.: Pago por transferencia o efectivo. Entrega en 48 h en Córdoba capital."
                  onChange={(event) => setNotes(event.target.value)}
                />
              </label>
              <label className="field quote-valid">
                <span>Válido por</span>
                <span className="quote-valid-input">
                  <input
                    type="number"
                    className="input"
                    min={1}
                    max={365}
                    value={validDays}
                    onChange={(event) => setValidDays(event.target.value)}
                  />
                  días
                </span>
              </label>
            </>
          ) : quote?.notes ? (
            <p className="quote-notes">{quote.notes}</p>
          ) : null}

          {quote && !editable ? (
            <p className="muted quote-meta">
              {quote.sentAt ? `Enviado el ${new Date(quote.sentAt).toLocaleDateString('es-AR')}. ` : ''}
              {quote.validUntil ? `Válido hasta el ${new Date(quote.validUntil).toLocaleDateString('es-AR')}. ` : ''}
              {quote.respondedBy === 'cliente' ? 'El cliente lo aceptó desde el link. ' : ''}
              {quote.rejectReason ? `Motivo: ${quote.rejectReason}.` : ''}{' '}
              <a href={publicQuoteUrl(quote.publicToken)} target="_blank" rel="noreferrer">
                Ver como lo ve el cliente
              </a>
            </p>
          ) : null}

          {rejecting ? (
            <div className="quote-reject">
              <input
                type="text"
                className="input"
                value={rejectReason}
                maxLength={300}
                placeholder="Motivo (opcional): precio, plazo, compró en otro lado…"
                aria-label="Motivo del rechazo"
                onChange={(event) => setRejectReason(event.target.value)}
              />
              <button type="button" className="btn btn-ink btn-sm" disabled={busy} onClick={() => void handleReject()}>
                Confirmar rechazo
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRejecting(false)}>
                Cancelar
              </button>
            </div>
          ) : null}

          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="modal-actions quote-actions">
            {editable ? (
              <>
                {quote ? (
                  <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void handleDelete()}>
                    Borrar
                  </button>
                ) : null}
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void handleSave()}>
                  Guardar borrador
                </button>
                <button type="button" className="btn btn-ghost" disabled={busy || items.length === 0} onClick={() => void handleCopy()}>
                  Copiar texto y link
                </button>
                {conversationId ? (
                  <button type="button" className="btn btn-ink" disabled={busy || items.length === 0} onClick={() => void handleSendChat()}>
                    {busy ? 'Enviando…' : 'Enviar por el chat'}
                  </button>
                ) : null}
              </>
            ) : quote ? (
              <>
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void handleDuplicate()}>
                  Nueva versión
                </button>
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void handleCopy()}>
                  Copiar texto y link
                </button>
                {quote.status !== 'rejected' && !rejecting ? (
                  <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setRejecting(true)}>
                    Rechazado
                  </button>
                ) : null}
                {quote.status !== 'accepted' ? (
                  <button type="button" className="btn btn-ink" disabled={busy} onClick={() => void handleAccept()}>
                    Aceptado
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </Modal>
  )
}
