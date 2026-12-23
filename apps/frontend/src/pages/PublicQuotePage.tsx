import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { ApiError, acceptPublicQuote, getPublicQuote, type PublicQuote } from '../lib/api.ts'
import { formatCents, formatQuantity, lineTotal, quoteTotals } from '../lib/quoteText.ts'

function longDate(iso: string): string {
  return new Date(iso).toLocaleDateString('es-AR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'America/Argentina/Cordoba',
  })
}

/** Lo que ve el cliente al abrir el link: el presupuesto listo para imprimir y aceptar. */
export function PublicQuotePage() {
  const { token = '' } = useParams<{ token: string }>()
  const [quote, setQuote] = useState<PublicQuote | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [accepting, setAccepting] = useState(false)
  const [acceptError, setAcceptError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    getPublicQuote(token)
      .then((data) => {
        if (!cancelled) setQuote(data)
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(
            caught instanceof ApiError && caught.status === 404
              ? 'Este presupuesto no existe o ya no está disponible.'
              : 'No se pudo abrir el presupuesto. Probá de nuevo en un rato.',
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [token])

  useEffect(() => {
    if (quote) document.title = `Presupuesto N.º ${quote.number} · ${quote.business.name}`
  }, [quote])

  const handleAccept = async () => {
    setAccepting(true)
    setAcceptError(null)
    try {
      const result = await acceptPublicQuote(token)
      setQuote((current) => (current ? { ...current, displayStatus: result.displayStatus } : current))
    } catch (caught) {
      setAcceptError(caught instanceof ApiError ? caught.message : 'No se pudo aceptar. Probá de nuevo.')
    } finally {
      setAccepting(false)
    }
  }

  if (error) {
    return (
      <main className="public-quote">
        <p className="muted">{error}</p>
      </main>
    )
  }
  if (!quote) {
    return (
      <main className="public-quote">
        <p className="muted">Cargando presupuesto…</p>
      </main>
    )
  }

  const totals = quoteTotals(quote.items, quote.discountPercent)
  const details = [quote.business.zona, quote.business.horarios, quote.business.web].filter(Boolean)

  return (
    <main className="public-quote">
      <article className="public-quote-sheet">
        <header className="public-quote-head">
          <div>
            <h1>{quote.business.name}</h1>
            {details.length > 0 ? <p className="muted">{details.join(' · ')}</p> : null}
          </div>
          <div className="public-quote-number">
            <strong>Presupuesto N.º {quote.number}</strong>
            {quote.sentAt ? <span>{longDate(quote.sentAt)}</span> : null}
          </div>
        </header>

        {quote.contactName ? <p>Para: {quote.contactName}</p> : null}

        <table className="public-quote-table">
          <thead>
            <tr>
              <th>Descripción</th>
              <th className="num">Cant.</th>
              <th className="num">Precio</th>
              <th className="num">Importe</th>
            </tr>
          </thead>
          <tbody>
            {quote.items.map((item, index) => (
              <tr key={index}>
                <td>{item.description}</td>
                <td className="num">{formatQuantity(item.quantity)}</td>
                <td className="num">{formatCents(item.unitPrice)}</td>
                <td className="num">{formatCents(lineTotal(item))}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            {totals.discount > 0 ? (
              <>
                <tr>
                  <td colSpan={3}>Subtotal</td>
                  <td className="num">{formatCents(totals.subtotal)}</td>
                </tr>
                <tr>
                  <td colSpan={3}>Descuento {quote.discountPercent} %</td>
                  <td className="num">−{formatCents(totals.discount)}</td>
                </tr>
              </>
            ) : null}
            <tr className="public-quote-total">
              <td colSpan={3}>Total</td>
              <td className="num">{formatCents(totals.total)}</td>
            </tr>
          </tfoot>
        </table>

        {quote.notes ? <p className="public-quote-notes">{quote.notes}</p> : null}
        {quote.business.mediosDePago ? <p className="muted">Medios de pago: {quote.business.mediosDePago}</p> : null}
        {quote.validUntil ? <p className="muted">Válido hasta el {longDate(quote.validUntil)}.</p> : null}

        <div className="public-quote-actions">
          {quote.displayStatus === 'accepted' ? (
            <p className="form-success">Presupuesto aceptado. ¡Gracias! En breve te contactamos.</p>
          ) : quote.displayStatus === 'sent' ? (
            <button type="button" className="btn btn-ink" disabled={accepting} onClick={() => void handleAccept()}>
              {accepting ? 'Aceptando…' : 'Aceptar presupuesto'}
            </button>
          ) : (
            <p className="muted">
              {quote.displayStatus === 'expired'
                ? 'Este presupuesto venció. Pedí uno actualizado por el mismo chat.'
                : 'Este presupuesto ya no está vigente.'}
            </p>
          )}
          <button type="button" className="btn btn-ghost" onClick={() => window.print()}>
            Imprimir o guardar PDF
          </button>
        </div>
        {acceptError ? (
          <p className="form-error" role="alert">
            {acceptError}
          </p>
        ) : null}
      </article>
    </main>
  )
}
