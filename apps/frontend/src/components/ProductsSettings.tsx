import { useCallback, useEffect, useState } from 'react'
import {
  ApiError,
  getProducts,
  startProductTrial,
  type ProductItem,
  type ProductStatus,
} from '../lib/api.ts'
import { useToast } from '../context/ToastContext.tsx'

const DAY_MS = 24 * 60 * 60 * 1000

function trialDaysLeft(trialEndsAt: string | null): number {
  if (!trialEndsAt) {
    return 0
  }
  const ends = new Date(trialEndsAt).getTime()
  if (Number.isNaN(ends)) {
    return 0
  }
  return Math.max(0, Math.ceil((ends - Date.now()) / DAY_MS))
}

function statusTag(
  status: ProductStatus | null,
  trialEndsAt: string | null,
): { label: string; className: string } | null {
  if (!status) {
    return null
  }
  if (status === 'active') {
    return { label: 'Activo', className: 'tag tag-sage' }
  }
  if (status === 'trialing') {
    const days = trialDaysLeft(trialEndsAt)
    const daysLabel = days === 1 ? 'queda 1 día' : `quedan ${days} días`
    return { label: `Prueba gratis · ${daysLabel}`, className: 'tag tag-amber' }
  }
  if (status === 'past_due') {
    return { label: 'Pago pendiente', className: 'tag tag-amber' }
  }
  if (status === 'expired') {
    return { label: 'Vencido', className: 'tag tag-neutral' }
  }
  if (status === 'suspended') {
    return { label: 'Suspendido', className: 'tag tag-red' }
  }
  return { label: 'Cancelado', className: 'tag tag-neutral' }
}

export function ProductsSettings() {
  const toast = useToast()
  const [products, setProducts] = useState<ProductItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pendingId, setPendingId] = useState<ProductItem['id'] | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setProducts(await getProducts())
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar los productos.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function startTrial(product: ProductItem) {
    setPendingId(product.id)
    setError(null)
    try {
      await startProductTrial(product.id)
      toast.success(`Prueba de ${product.name} activada.`)
      await load()
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo iniciar la prueba.')
    } finally {
      setPendingId(null)
    }
  }

  return (
    <div className="products-settings">
      <h3 className="h3">Productos</h3>
      <p className="muted">Elegí qué productos de Kora usa tu empresa.</p>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      {loading ? (
        <div className="products-grid" aria-hidden="true">
          {[0, 1, 2].map((key) => (
            <div key={key} className="card product-card">
              <span className="skeleton skeleton-line" />
              <span className="skeleton skeleton-line skeleton-line-short" />
              <span className="skeleton skeleton-line" />
            </div>
          ))}
        </div>
      ) : (
        <div className="products-grid">
          {products.map((product) => {
            const tag = statusTag(product.status, product.trialEndsAt)
            const contracted = product.status !== null
            return (
              <article key={product.id} className="card product-card">
                <div className="product-card-head">
                  <h4 className="h3">{product.name}</h4>
                  {tag ? <span className={tag.className}>{tag.label}</span> : null}
                  {!contracted && !product.available ? (
                    <span className="tag tag-neutral">Próximamente</span>
                  ) : null}
                </div>
                <p className="muted">{product.description}</p>
                {contracted ? (
                  <p className="product-card-note">Incluido en tu cuenta</p>
                ) : product.available ? (
                  <button
                    type="button"
                    className="btn btn-ink"
                    disabled={pendingId !== null}
                    onClick={() => void startTrial(product)}
                  >
                    {pendingId === product.id ? 'Activando…' : 'Probar 14 días gratis'}
                  </button>
                ) : null}
              </article>
            )
          })}
        </div>
      )}

      <p className="muted products-footnote">
        Contratá cada producto por separado o en combo con descuento. Los precios de los combos se
        muestran en Facturación.
      </p>
    </div>
  )
}
