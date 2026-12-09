import { useEffect, useState, type FormEvent } from 'react'
import { Modal } from '../../components/Modal.tsx'
import {
  adjustVariantStock,
  type StockAdjustMode,
  type StockAdjustResult,
} from '../../lib/api.ts'
import { storeErrorMessage } from './storeShared.tsx'

export function StockAdjustModal({
  open,
  variantId,
  sku,
  productName,
  currentStock,
  onClose,
  onAdjusted,
}: {
  open: boolean
  variantId: string
  sku: string
  productName: string
  currentStock: number
  onClose: () => void
  onAdjusted: (result: StockAdjustResult) => void
}) {
  const [mode, setMode] = useState<StockAdjustMode>('add')
  const [quantity, setQuantity] = useState('1')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      return
    }
    setMode('add')
    setQuantity('1')
    setNote('')
    setError(null)
    setSaving(false)
  }, [open, variantId])

  const qty = Number(quantity)
  const qtyValid = Number.isFinite(qty) && quantity.trim() !== '' && (mode === 'set' ? qty >= 0 : Number.isInteger(qty))
  let resulting = currentStock
  if (qtyValid) {
    resulting = mode === 'set' ? Math.trunc(qty) : currentStock + Math.trunc(qty)
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    if (!qtyValid) {
      setError(mode === 'set' ? 'Ingresá una cantidad válida (≥ 0).' : 'Ingresá un entero (puede ser negativo).')
      return
    }
    const truncated = Math.trunc(qty)
    if (mode === 'add' && truncated === 0) {
      setError('La cantidad no puede ser 0.')
      return
    }
    if (resulting < 0) {
      setError('El stock no puede quedar negativo.')
      return
    }
    setSaving(true)
    try {
      const result = await adjustVariantStock(variantId, {
        mode,
        quantity: truncated,
        note: note.trim() || undefined,
      })
      onAdjusted(result)
      onClose()
    } catch (caught) {
      setError(storeErrorMessage(caught, 'No se pudo ajustar el stock.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal open={open} title="Ajustar stock" onClose={onClose} panelClassName="store-stock-modal">
      <form className="store-form" onSubmit={onSubmit}>
        <p className="muted store-stock-modal-meta">
          {productName} · SKU {sku} · actual: <strong>{currentStock}</strong>
        </p>

        <div className="segmented" role="group" aria-label="Modo de ajuste">
          <button
            type="button"
            className={mode === 'add' ? 'is-active' : ''}
            aria-pressed={mode === 'add'}
            onClick={() => setMode('add')}
          >
            Sumar / restar
          </button>
          <button
            type="button"
            className={mode === 'set' ? 'is-active' : ''}
            aria-pressed={mode === 'set'}
            onClick={() => setMode('set')}
          >
            Fijar en
          </button>
        </div>

        <label className="field">
          <span>Cantidad</span>
          <div className="control">
            <input
              type="number"
              inputMode="numeric"
              step={1}
              min={mode === 'set' ? 0 : undefined}
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
              required
            />
          </div>
        </label>

        <label className="field">
          <span>Nota (opcional)</span>
          <div className="control">
            <input
              type="text"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Ej. inventario físico"
            />
          </div>
        </label>

        <p className={resulting < 0 ? 'store-stock is-out' : 'muted'}>
          Stock resultante: <strong>{qtyValid ? resulting : '—'}</strong>
        </p>

        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={saving}>
            Cancelar
          </button>
          <button type="submit" className="btn btn-ink" disabled={saving}>
            {saving ? 'Guardando…' : 'Confirmar'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
