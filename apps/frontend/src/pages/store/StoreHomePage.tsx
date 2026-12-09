import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ListSkeleton } from '../../components/Skeleton.tsx'
import { useToast } from '../../context/ToastContext.tsx'
import {
  ApiError,
  formatStorePrice,
  getStockMovements,
  getStore,
  getStoreOrders,
  getStoreProducts,
  isProductNotEnabledError,
  saveStore,
  type Store,
  type StoreOrderSummary,
  type StoreProductSummary,
  type StoreStockMovement,
} from '../../lib/api.ts'
import {
  asStoreNumber,
  copyText,
  formatDateTime,
  movementReasonLabel,
  orderStatusClass,
  orderStatusLabel,
  ProductLockedEmpty,
  publicStoreUrl,
  shippingMethodLabel,
  slugify,
  storeErrorMessage,
} from './storeShared.tsx'

export function StoreHomePage() {
  const toast = useToast()
  const [store, setStore] = useState<Store | null>(null)
  const [products, setProducts] = useState<StoreProductSummary[]>([])
  const [lowStockCount, setLowStockCount] = useState(0)
  const [movements, setMovements] = useState<StoreStockMovement[]>([])
  const [orders, setOrders] = useState<StoreOrderSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [productLocked, setProductLocked] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needsCreate, setNeedsCreate] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [copied, setCopied] = useState(false)

  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setProductLocked(false)
    setNeedsCreate(false)
    ;(async () => {
      try {
        const current = await getStore()
        if (cancelled) return
        setStore(current)
        const [productList, lowStockList, movementList, orderList] = await Promise.all([
          getStoreProducts(),
          getStoreProducts({ lowStock: true }),
          getStockMovements({ limit: 8 }),
          getStoreOrders({ limit: 5 }).catch(() => [] as StoreOrderSummary[]),
        ])
        if (cancelled) return
        setProducts(productList)
        setLowStockCount(lowStockList.filter((product) => product.totalStock > 0).length)
        setMovements(movementList)
        setOrders(orderList)
        setError(null)
      } catch (caught) {
        if (cancelled) return
        if (isProductNotEnabledError(caught)) {
          setProductLocked(true)
          setError(null)
        } else if (caught instanceof ApiError && (caught.code === 'store_not_found' || caught.status === 404)) {
          setNeedsCreate(true)
          setStore(null)
          setError(null)
        } else {
          setError(storeErrorMessage(caught, 'No se pudo cargar la tienda.'))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  async function onCreate(event: FormEvent) {
    event.preventDefault()
    setCreateError(null)
    const trimmedName = name.trim()
    const trimmedSlug = (slugTouched ? slug : slugify(trimmedName)).trim()
    if (!trimmedName) {
      setCreateError('El nombre es obligatorio.')
      return
    }
    if (!trimmedSlug) {
      setCreateError('El slug es obligatorio.')
      return
    }
    setCreating(true)
    try {
      const created = await saveStore({ name: trimmedName, slug: trimmedSlug, currency: 'ARS' })
      setStore(created)
      setNeedsCreate(false)
      setProducts([])
      setLowStockCount(0)
      setMovements([])
      setOrders([])
      toast.success('Tienda creada.')
    } catch (caught) {
      setCreateError(storeErrorMessage(caught, 'No se pudo crear la tienda.'))
    } finally {
      setCreating(false)
    }
  }

  async function onPublish() {
    if (!store) return
    setPublishing(true)
    try {
      const saved = await saveStore({
        name: store.name,
        slug: store.slug,
        currency: store.currency,
        contactEmail: store.contactEmail,
        contactPhone: store.contactPhone,
        status: 'published',
        pickupEnabled: store.pickupEnabled ?? true,
        pickupAddress: store.pickupAddress,
        shippingEnabled: store.shippingEnabled ?? false,
        shippingCost: asStoreNumber(store.shippingCost),
      })
      setStore(saved)
      toast.success('Tienda publicada.')
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo publicar la tienda.'))
    } finally {
      setPublishing(false)
    }
  }

  async function onCopyLink() {
    if (!store) return
    const ok = await copyText(publicStoreUrl(store.slug))
    if (ok) {
      setCopied(true)
      toast.success('Link copiado.')
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error('No se pudo copiar el link.')
    }
  }

  if (productLocked) {
    return <ProductLockedEmpty eyebrow="Tienda" title="Resumen" />
  }

  if (loading) {
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">Resumen</h1>
          </div>
        </div>
        <ListSkeleton rows={5} />
      </div>
    )
  }

  if (needsCreate) {
    const previewSlug = (slugTouched ? slug : slugify(name)).trim() || 'tu-tienda'
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">Creá tu tienda</h1>
            <p className="muted">Definí el nombre y el slug para empezar.</p>
          </div>
        </div>
        <section className="card store-create-card">
          <form className="store-form" onSubmit={onCreate}>
            <label className="field">
              <span>Nombre</span>
              <div className="control">
                <input
                  type="text"
                  value={name}
                  onChange={(event) => {
                    const next = event.target.value
                    setName(next)
                    if (!slugTouched) {
                      setSlug(slugify(next))
                    }
                  }}
                  placeholder="Mi tienda"
                  autoFocus
                  required
                />
              </div>
            </label>
            <label className="field">
              <span>Slug</span>
              <div className="control">
                <input
                  type="text"
                  value={slugTouched ? slug : slugify(name)}
                  onChange={(event) => {
                    setSlugTouched(true)
                    setSlug(slugify(event.target.value))
                  }}
                  placeholder="mi-tienda"
                  required
                />
              </div>
            </label>
            <p className="muted field-note">
              Vista previa: <code>…/t/{previewSlug}</code>
            </p>
            {createError ? (
              <p className="form-error" role="alert">
                {createError}
              </p>
            ) : null}
            <button type="submit" className="btn btn-ink" disabled={creating}>
              {creating ? 'Creando…' : 'Crear tienda'}
            </button>
          </form>
        </section>
      </div>
    )
  }

  if (error) {
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">Resumen</h1>
          </div>
        </div>
        <p className="form-error" role="alert">
          {error}
        </p>
      </div>
    )
  }

  const active = products.filter((p) => p.status === 'active').length
  const draft = products.filter((p) => p.status === 'draft').length
  const outOfStock = products.filter((p) => p.totalStock <= 0).length
  const published = store?.status === 'published'
  const storeUrl = store ? publicStoreUrl(store.slug) : null

  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Tienda</p>
          <h1 className="h1">{store?.name ?? 'Resumen'}</h1>
          <p className="muted">Catálogo, pedidos y configuración de tu tienda.</p>
        </div>
        <div className="inbox-actions">
          <Link className="btn btn-ghost" to="/tienda/pedidos">
            Ver pedidos
          </Link>
          <Link className="btn btn-ink" to="/tienda/productos/nuevo">
            Nuevo producto
          </Link>
        </div>
      </div>

      <div className="store-banner store-banner-row" role="status">
        {published && storeUrl ? (
          <>
            <span>
              Tu tienda está publicada: <code>{storeUrl}</code>
            </span>
            <span className="store-banner-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void onCopyLink()}>
                {copied ? 'Copiado' : 'Copiar link'}
              </button>
              <a className="btn btn-ink btn-sm" href={storeUrl} target="_blank" rel="noreferrer">
                Abrir
              </a>
            </span>
          </>
        ) : (
          <>
            <span>Tu tienda está en borrador.</span>
            <button
              type="button"
              className="btn btn-ink btn-sm"
              disabled={publishing}
              onClick={() => void onPublish()}
            >
              {publishing ? 'Publicando…' : 'Publicar'}
            </button>
          </>
        )}
      </div>

      <section className="stats" aria-label="Métricas de la tienda">
        <div className="stat">
          <div className="eyebrow">Activos</div>
          <div className="value num">{active}</div>
        </div>
        <div className="stat">
          <div className="eyebrow">Sin stock</div>
          <div className="value num">{outOfStock}</div>
        </div>
        <div className="stat">
          <div className="eyebrow">Stock bajo</div>
          <div className="value num">{lowStockCount}</div>
        </div>
        <div className="stat">
          <div className="eyebrow">Borrador</div>
          <div className="value num">{draft}</div>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <p className="eyebrow">Ventas</p>
            <h2 className="h3 card-title">Últimos pedidos</h2>
          </div>
          <Link className="link-underline card-link" to="/tienda/pedidos">
            Ver todo
          </Link>
        </div>
        {orders.length === 0 ? (
          <p className="muted">Todavía no hay pedidos.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Fecha</th>
                  <th>Comprador</th>
                  <th>Entrega</th>
                  <th>Total</th>
                  <th>Estado</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((order) => (
                  <tr key={order.id}>
                    <td>
                      <Link className="table-link" to={`/tienda/pedidos/${order.id}`}>
                        #{order.number}
                      </Link>
                    </td>
                    <td>{formatDateTime(order.createdAt)}</td>
                    <td>
                      {order.buyerName}
                      <div className="muted">{order.buyerEmail}</div>
                    </td>
                    <td>{shippingMethodLabel(order.shippingMethod)}</td>
                    <td className="num">
                      {formatStorePrice(asStoreNumber(order.total), order.currency || store?.currency || 'ARS')}
                    </td>
                    <td>
                      <span className={orderStatusClass(order.status)}>
                        {orderStatusLabel(order.status)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <p className="eyebrow">Inventario</p>
            <h2 className="h3 card-title">Últimos movimientos</h2>
          </div>
          <Link className="link-underline card-link" to="/tienda/inventario">
            Ver todo
          </Link>
        </div>
        {movements.length === 0 ? (
          <p className="muted">Todavía no hay movimientos de stock.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Producto</th>
                  <th>Cambio</th>
                  <th>Stock</th>
                  <th>Motivo</th>
                </tr>
              </thead>
              <tbody>
                {movements.map((movement) => (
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
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
