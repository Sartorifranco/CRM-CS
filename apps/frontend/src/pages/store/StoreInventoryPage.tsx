import { useCallback, useEffect, useMemo, useState } from 'react'
import { TableSkeleton } from '../../components/Skeleton.tsx'
import { useToast } from '../../context/ToastContext.tsx'
import {
  getStockMovements,
  getStoreProducts,
  isProductNotEnabledError,
  type StoreProductSummary,
  type StoreStockMovement,
  type StoreVariant,
  getStoreProduct,
} from '../../lib/api.ts'
import { StockAdjustModal } from './StockAdjustModal.tsx'
import {
  formatAttributes,
  formatDateTime,
  movementReasonLabel,
  ProductLockedEmpty,
  stockClass,
  storeErrorMessage,
} from './storeShared.tsx'

interface InventoryRow {
  variant: StoreVariant
  productId: string
  productName: string
  attributes: Record<string, string>
}

export function StoreInventoryPage() {
  const toast = useToast()
  const [rows, setRows] = useState<InventoryRow[]>([])
  const [movements, setMovements] = useState<StoreStockMovement[]>([])
  const [loading, setLoading] = useState(true)
  const [productLocked, setProductLocked] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [stockFilter, setStockFilter] = useState<'all' | 'low' | 'out'>('all')
  const [adjusting, setAdjusting] = useState<InventoryRow | null>(null)

  const load = useCallback(async () => {
    const summaries = await getStoreProducts()
    const detailed = await Promise.all(
      summaries.map(async (summary: StoreProductSummary) => {
        try {
          const product = await getStoreProduct(summary.id)
          return product.variants.map((variant) => ({
            variant,
            productId: product.id,
            productName: product.name,
            attributes: variant.attributes,
          }))
        } catch {
          return [] as InventoryRow[]
        }
      }),
    )
    setRows(detailed.flat())
    const movementList = await getStockMovements({ limit: 50 })
    setMovements(movementList)
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    load()
      .then(() => {
        if (!cancelled) {
          setError(null)
          setProductLocked(false)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          if (isProductNotEnabledError(caught)) {
            setProductLocked(true)
            setError(null)
          } else {
            setError(storeErrorMessage(caught, 'No se pudo cargar el inventario.'))
          }
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [load])

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    return rows.filter((row) => {
      if (stockFilter === 'out' && row.variant.stock > 0) return false
      if (stockFilter === 'low' && !(row.variant.stock > 0 && row.variant.stock <= 3)) return false
      if (!term) return true
      const hay = `${row.productName} ${row.variant.sku} ${formatAttributes(row.attributes)}`.toLowerCase()
      return hay.includes(term)
    })
  }, [rows, search, stockFilter])

  if (productLocked) {
    return <ProductLockedEmpty eyebrow="Tienda" title="Inventario" />
  }

  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Tienda</p>
          <h1 className="h1">Inventario</h1>
          <p className="muted">Stock por variante y historial de movimientos.</p>
        </div>
      </div>

      <div className="store-filters" role="search">
        <div className="control store-search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar producto, SKU o atributo…"
            aria-label="Buscar en inventario"
          />
        </div>
        <div className="segmented" role="group" aria-label="Filtro de stock">
          {(
            [
              ['all', 'Todos'],
              ['low', 'Stock bajo'],
              ['out', 'Sin stock'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={stockFilter === id ? 'is-active' : ''}
              aria-pressed={stockFilter === id}
              onClick={() => setStockFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="card table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Producto</th>
              <th>Atributos</th>
              <th>SKU</th>
              <th>Stock</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <TableSkeleton columns={5} rows={6} />
            ) : filtered.length === 0 ? (
              <tr>
                <td colSpan={5}>
                  <p className="muted">No hay variantes para este filtro.</p>
                </td>
              </tr>
            ) : (
              filtered.map((row) => (
                <tr key={row.variant.id}>
                  <td>{row.productName}</td>
                  <td>{formatAttributes(row.attributes)}</td>
                  <td>
                    <code>{row.variant.sku}</code>
                  </td>
                  <td className={stockClass(row.variant.stock)}>{row.variant.stock}</td>
                  <td className="store-row-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setAdjusting(row)}
                    >
                      Ajustar
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section className="card table-wrap">
        <div className="card-head">
          <div>
            <p className="eyebrow">Historial</p>
            <h2 className="h3 card-title">Movimientos de stock</h2>
          </div>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Producto / SKU</th>
              <th>Cambio</th>
              <th>Stock final</th>
              <th>Motivo</th>
              <th>Usuario</th>
              <th>Nota</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <TableSkeleton columns={7} rows={4} />
            ) : movements.length === 0 ? (
              <tr>
                <td colSpan={7}>
                  <p className="muted">Todavía no hay movimientos.</p>
                </td>
              </tr>
            ) : (
              movements.map((movement) => (
                <tr key={movement.id}>
                  <td>{formatDateTime(movement.createdAt)}</td>
                  <td>
                    {movement.variant.productName}
                    <div className="muted">{movement.variant.sku}</div>
                  </td>
                  <td className={movement.delta < 0 ? 'store-stock is-out' : 'store-stock'}>
                    {movement.delta > 0 ? `+${movement.delta}` : movement.delta}
                  </td>
                  <td>{movement.stockAfter}</td>
                  <td>{movementReasonLabel(movement.reason)}</td>
                  <td>{movement.user?.name ?? '—'}</td>
                  <td>{movement.note || '—'}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      {adjusting ? (
        <StockAdjustModal
          open
          variantId={adjusting.variant.id}
          sku={adjusting.variant.sku}
          productName={adjusting.productName}
          currentStock={adjusting.variant.stock}
          onClose={() => setAdjusting(null)}
          onAdjusted={(result) => {
            setRows((current) =>
              current.map((row) =>
                row.variant.id === result.variant.id
                  ? { ...row, variant: { ...row.variant, ...result.variant } }
                  : row,
              ),
            )
            setMovements((current) => [result.movement, ...current].slice(0, 50))
            toast.success('Stock actualizado.')
          }}
        />
      ) : null}
    </div>
  )
}
