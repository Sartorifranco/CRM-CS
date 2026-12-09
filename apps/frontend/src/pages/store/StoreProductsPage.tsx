import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { TableSkeleton } from '../../components/Skeleton.tsx'
import {
  formatStorePrice,
  getCategories,
  getStore,
  getStoreProducts,
  isProductNotEnabledError,
  mediaUrl,
  type StoreCategory,
  type StoreProductStatus,
  type StoreProductSummary,
} from '../../lib/api.ts'
import {
  ProductLockedEmpty,
  productStatusClass,
  productStatusLabel,
  stockClass,
  storeErrorMessage,
} from './storeShared.tsx'

export function StoreProductsPage() {
  const navigate = useNavigate()
  const [products, setProducts] = useState<StoreProductSummary[]>([])
  const [categories, setCategories] = useState<StoreCategory[]>([])
  const [currency, setCurrency] = useState('ARS')
  const [loading, setLoading] = useState(true)
  const [productLocked, setProductLocked] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [search, setSearch] = useState('')
  const [searchApplied, setSearchApplied] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [status, setStatus] = useState<StoreProductStatus | ''>('')
  const [lowStock, setLowStock] = useState(false)

  const load = useCallback(async () => {
    const [store, cats, list] = await Promise.all([
      getStore().catch(() => null),
      getCategories().catch(() => [] as StoreCategory[]),
      getStoreProducts({
        search: searchApplied || undefined,
        categoryId: categoryId || undefined,
        status: status || undefined,
        lowStock: lowStock || undefined,
      }),
    ])
    if (store) setCurrency(store.currency || 'ARS')
    setCategories(cats)
    setProducts(list)
  }, [searchApplied, categoryId, status, lowStock])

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
            setError(storeErrorMessage(caught, 'No se pudieron cargar los productos.'))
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
    return <ProductLockedEmpty eyebrow="Tienda" title="Productos" />
  }

  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Tienda</p>
          <h1 className="h1">Productos</h1>
          <p className="muted">Catálogo con variantes, precios e imágenes.</p>
        </div>
        <div className="inbox-actions">
          <Link className="btn btn-ink" to="/tienda/productos/nuevo">
            Nuevo producto
          </Link>
        </div>
      </div>

      <div className="store-filters">
        <form
          className="control store-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault()
            setSearchApplied(search.trim())
          }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por nombre o SKU…"
            aria-label="Buscar productos"
          />
        </form>

        <div className="control select">
          <select
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
            aria-label="Filtrar por categoría"
          >
            <option value="">Todas las categorías</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </select>
        </div>

        <div className="control select">
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as StoreProductStatus | '')}
            aria-label="Filtrar por estado"
          >
            <option value="">Todos los estados</option>
            <option value="active">Activo</option>
            <option value="draft">Borrador</option>
            <option value="archived">Archivado</option>
          </select>
        </div>

        <button
          type="button"
          className={lowStock ? 'store-filter-chip is-active' : 'store-filter-chip'}
          aria-pressed={lowStock}
          onClick={() => setLowStock((value) => !value)}
        >
          Stock bajo
        </button>
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="card table-wrap">
        <table className="table store-products-table">
          <thead>
            <tr>
              <th>Producto</th>
              <th>Estado</th>
              <th>Precio</th>
              <th>Stock</th>
              <th>Variantes</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <TableSkeleton columns={5} rows={5} avatarColumn />
            ) : products.length === 0 ? (
              <tr>
                <td colSpan={5}>
                  <div className="store-empty">
                    <p className="muted">No hay productos con estos filtros.</p>
                    <Link className="btn btn-ink" to="/tienda/productos/nuevo">
                      Nuevo producto
                    </Link>
                  </div>
                </td>
              </tr>
            ) : (
              products.map((product) => {
                const priceLabel =
                  product.priceFrom === product.priceTo
                    ? formatStorePrice(product.priceFrom, currency)
                    : `${formatStorePrice(product.priceFrom, currency)} – ${formatStorePrice(product.priceTo, currency)}`
                return (
                  <tr
                    key={product.id}
                    className="store-row-click"
                    tabIndex={0}
                    onClick={() => navigate(`/tienda/productos/${product.id}`)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        navigate(`/tienda/productos/${product.id}`)
                      }
                    }}
                  >
                    <td>
                      <div className="store-product-cell">
                        {product.imageUrl ? (
                          <img
                            className="store-thumb"
                            src={mediaUrl(product.imageUrl)}
                            alt=""
                          />
                        ) : (
                          <span className="store-thumb store-thumb-empty" aria-hidden="true" />
                        )}
                        <div>
                          <strong>{product.name}</strong>
                          <div className="muted">{product.category?.name ?? 'Sin categoría'}</div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span className={productStatusClass(product.status)}>
                        {productStatusLabel(product.status)}
                      </span>
                    </td>
                    <td>{priceLabel}</td>
                    <td className={stockClass(product.totalStock)}>{product.totalStock}</td>
                    <td>{product.variantCount}</td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </section>
    </div>
  )
}
