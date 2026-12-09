import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { TableSkeleton } from '../../components/Skeleton.tsx'
import {
  ApiError,
  formatStorePrice,
  getStore,
  getStoreOrders,
  isProductNotEnabledError,
  type StoreOrderStatus,
  type StoreOrderSummary,
} from '../../lib/api.ts'
import {
  asStoreNumber,
  formatDateTime,
  orderStatusClass,
  orderStatusLabel,
  ProductLockedEmpty,
  publicStoreUrl,
  shippingMethodLabel,
  storeErrorMessage,
} from './storeShared.tsx'

type StatusFilter = '' | StoreOrderStatus

const STATUS_FILTERS: { id: StatusFilter; label: string }[] = [
  { id: '', label: 'Todos' },
  { id: 'pending_payment', label: 'Pendientes de pago' },
  { id: 'paid', label: 'Pagados' },
  { id: 'preparing', label: 'Preparando' },
  { id: 'shipped', label: 'Enviados' },
  { id: 'ready_for_pickup', label: 'Listos para retirar' },
  { id: 'delivered', label: 'Entregados' },
  { id: 'cancelled', label: 'Cancelados' },
]

export function StoreOrdersPage() {
  const navigate = useNavigate()
  const [orders, setOrders] = useState<StoreOrderSummary[]>([])
  const [storeSlug, setStoreSlug] = useState<string | null>(null)
  const [storePublished, setStorePublished] = useState(false)
  const [currency, setCurrency] = useState('ARS')
  const [loading, setLoading] = useState(true)
  const [productLocked, setProductLocked] = useState(false)
  const [needsCreate, setNeedsCreate] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [search, setSearch] = useState('')
  const [searchApplied, setSearchApplied] = useState('')
  const [status, setStatus] = useState<StatusFilter>('')

  const load = useCallback(async () => {
    const [store, list] = await Promise.all([
      getStore(),
      getStoreOrders({
        search: searchApplied || undefined,
        status: (status || undefined) as StoreOrderStatus | undefined,
        limit: 100,
      }),
    ])
    setStoreSlug(store.slug)
    setStorePublished(store.status === 'published')
    setCurrency(store.currency || 'ARS')
    setOrders(list)
    setNeedsCreate(false)
  }, [searchApplied, status])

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
          } else if (
            caught instanceof ApiError &&
            (caught.code === 'store_not_found' || caught.status === 404)
          ) {
            setNeedsCreate(true)
            setOrders([])
            setError(null)
          } else {
            setError(storeErrorMessage(caught, 'No se pudieron cargar los pedidos.'))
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

  if (productLocked) {
    return <ProductLockedEmpty eyebrow="Tienda" title="Pedidos" />
  }

  const storeUrl = storeSlug ? publicStoreUrl(storeSlug) : null
  const emptyUnfiltered = !loading && orders.length === 0 && !searchApplied && !status

  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Tienda</p>
          <h1 className="h1">Pedidos</h1>
          <p className="muted">Compras de la tienda pública.</p>
        </div>
      </div>

      {needsCreate ? (
        <div className="store-empty">
          <p className="muted">Todavía no creaste tu tienda.</p>
          <Link className="btn btn-ink" to="/tienda">
            Crear tienda
          </Link>
        </div>
      ) : (
        <>
          <div className="store-filters">
            <form
              className="control store-search"
              role="search"
              onSubmit={(event) => {
                event.preventDefault()
                setSearchApplied(search.trim())
              }}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-3.5-3.5" />
              </svg>
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar por nombre, email o número…"
                aria-label="Buscar pedidos"
              />
            </form>

            <div className="store-filter-chips" role="group" aria-label="Filtrar por estado">
              {STATUS_FILTERS.map((filter) => (
                <button
                  key={filter.id || 'all'}
                  type="button"
                  className={status === filter.id ? 'store-filter-chip is-active' : 'store-filter-chip'}
                  aria-pressed={status === filter.id}
                  onClick={() => setStatus(filter.id)}
                >
                  {filter.label}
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
                  <th>#</th>
                  <th>Fecha</th>
                  <th>Comprador</th>
                  <th>Ítems</th>
                  <th>Entrega</th>
                  <th>Total</th>
                  <th>Estado</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <TableSkeleton columns={7} rows={5} />
                ) : orders.length === 0 ? (
                  <tr>
                    <td colSpan={7}>
                      <div className="store-empty">
                        {emptyUnfiltered ? (
                          <>
                            <p className="muted">
                              Todavía no hay pedidos. Cuando alguien compre en tu tienda, aparece acá.
                            </p>
                            {storePublished && storeUrl ? (
                              <a
                                className="btn btn-ink"
                                href={storeUrl}
                                target="_blank"
                                rel="noreferrer"
                              >
                                Abrir tienda
                              </a>
                            ) : (
                              <Link className="btn btn-ink" to="/tienda/configuracion">
                                Publicar tienda
                              </Link>
                            )}
                          </>
                        ) : (
                          <p className="muted">No hay pedidos con estos filtros.</p>
                        )}
                      </div>
                    </td>
                  </tr>
                ) : (
                  orders.map((order) => (
                    <tr
                      key={order.id}
                      className="store-row-click"
                      onClick={() => navigate(`/tienda/pedidos/${order.id}`)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          navigate(`/tienda/pedidos/${order.id}`)
                        }
                      }}
                      tabIndex={0}
                      role="link"
                    >
                      <td className="num">#{order.number}</td>
                      <td>{formatDateTime(order.createdAt)}</td>
                      <td>
                        <div>{order.buyerName}</div>
                        <div className="muted">{order.buyerEmail}</div>
                      </td>
                      <td className="num">{order.itemCount}</td>
                      <td>{shippingMethodLabel(order.shippingMethod)}</td>
                      <td className="num">
                        {formatStorePrice(asStoreNumber(order.total), order.currency || currency)}
                      </td>
                      <td>
                        <span className={orderStatusClass(order.status)}>
                          {orderStatusLabel(order.status)}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  )
}
