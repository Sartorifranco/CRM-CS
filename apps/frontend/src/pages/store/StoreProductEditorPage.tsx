import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useConfirm } from '../../components/ConfirmDialog.tsx'
import { ListSkeleton } from '../../components/Skeleton.tsx'
import { useToast } from '../../context/ToastContext.tsx'
import {
  createCategory,
  createStoreProduct,
  createVariant,
  deleteProductImage,
  deleteStoreProduct,
  deleteVariant,
  getCategories,
  getStore,
  getStoreProduct,
  isPlanLimitError,
  isProductNotEnabledError,
  mediaUrl,
  reorderProductImages,
  updateStoreProduct,
  updateVariant,
  uploadProductImage,
  type StoreCategory,
  type StoreImage,
  type StoreProduct,
  type StoreProductStatus,
  type StoreVariant,
} from '../../lib/api.ts'
import { StockAdjustModal } from './StockAdjustModal.tsx'
import {
  formatAttributes,
  IMAGE_ACCEPT,
  IMAGE_MAX_PER_PRODUCT,
  ProductLockedEmpty,
  storeErrorMessage,
  validateImageFile,
} from './storeShared.tsx'

interface AttrPair {
  key: string
  value: string
}

interface DraftVariant {
  localId: string
  serverId?: string
  sku: string
  price: string
  compareAtPrice: string
  stock: string
  attributes: AttrPair[]
}

function newLocalId(): string {
  return `local-${Math.random().toString(36).slice(2, 10)}`
}

function emptyVariant(): DraftVariant {
  return {
    localId: newLocalId(),
    sku: '',
    price: '0',
    compareAtPrice: '',
    stock: '0',
    attributes: [],
  }
}

function attrsToPairs(attributes: Record<string, string>): AttrPair[] {
  return Object.entries(attributes).map(([key, value]) => ({ key, value }))
}

function pairsToAttrs(pairs: AttrPair[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const pair of pairs) {
    const key = pair.key.trim()
    if (!key) continue
    out[key] = pair.value.trim()
  }
  return out
}

function variantFromServer(variant: StoreVariant): DraftVariant {
  return {
    localId: variant.id,
    serverId: variant.id,
    sku: variant.sku,
    price: String(variant.price),
    compareAtPrice: variant.compareAtPrice != null ? String(variant.compareAtPrice) : '',
    stock: String(variant.stock),
    attributes: attrsToPairs(variant.attributes),
  }
}

export function StoreProductEditorPage() {
  const { id: routeId } = useParams<{ id: string }>()
  const isNew = !routeId
  const navigate = useNavigate()
  const toast = useToast()
  const confirm = useConfirm()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const [loading, setLoading] = useState(!isNew)
  const [productLocked, setProductLocked] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [productId, setProductId] = useState<string | null>(routeId ?? null)
  const [currency, setCurrency] = useState('ARS')
  const [categories, setCategories] = useState<StoreCategory[]>([])

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [status, setStatus] = useState<StoreProductStatus>('draft')
  const [categoryId, setCategoryId] = useState('')
  const [creatingCategory, setCreatingCategory] = useState(false)
  const [newCategoryName, setNewCategoryName] = useState('')
  const [variants, setVariants] = useState<DraftVariant[]>([emptyVariant()])
  const [images, setImages] = useState<StoreImage[]>([])
  const [imageError, setImageError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [planLimitHit, setPlanLimitHit] = useState(false)
  const [adjustVariant, setAdjustVariant] = useState<DraftVariant | null>(null)
  const [serverStocks, setServerStocks] = useState<Record<string, number>>({})

  const applyProduct = useCallback((product: StoreProduct) => {
    setProductId(product.id)
    setName(product.name)
    setDescription(product.description ?? '')
    setStatus(product.status)
    setCategoryId(product.category?.id ?? '')
    const drafts = product.variants.map(variantFromServer)
    setVariants(drafts.length > 0 ? drafts : [emptyVariant()])
    setServerStocks(
      Object.fromEntries(product.variants.map((variant) => [variant.id, variant.stock])),
    )
    setImages([...product.images].sort((a, b) => a.position - b.position))
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const [store, cats] = await Promise.all([
          getStore().catch(() => null),
          getCategories().catch(() => [] as StoreCategory[]),
        ])
        if (cancelled) return
        if (store) setCurrency(store.currency || 'ARS')
        setCategories(cats)
        if (!isNew && routeId) {
          setLoading(true)
          const product = await getStoreProduct(routeId)
          if (cancelled) return
          applyProduct(product)
        }
        setLoadError(null)
      } catch (caught) {
        if (cancelled) return
        if (isProductNotEnabledError(caught)) {
          setProductLocked(true)
        } else {
          setLoadError(storeErrorMessage(caught, 'No se pudo cargar el producto.'))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [applyProduct, isNew, routeId])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        const form = document.getElementById('store-product-form') as HTMLFormElement | null
        form?.requestSubmit()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  function updateVariantDraft(localId: string, patch: Partial<DraftVariant>) {
    setVariants((current) =>
      current.map((variant) => (variant.localId === localId ? { ...variant, ...patch } : variant)),
    )
  }

  function validateClient(): string | null {
    if (!name.trim()) return 'El nombre es obligatorio.'
    if (variants.length === 0) return 'Agregá al menos una variante.'
    for (const variant of variants) {
      if (!variant.sku.trim()) return 'Todas las variantes necesitan SKU.'
      const price = Number(variant.price)
      if (!Number.isFinite(price) || price < 0) return 'El precio debe ser un número ≥ 0.'
      if (variant.compareAtPrice.trim()) {
        const compare = Number(variant.compareAtPrice)
        if (!Number.isFinite(compare) || compare <= price) {
          return 'El precio tachado debe ser mayor que el precio.'
        }
      }
      if (isNew || !variant.serverId) {
        const stock = Number(variant.stock)
        if (!Number.isFinite(stock) || stock < 0 || !Number.isInteger(stock)) {
          return 'El stock inicial debe ser un entero ≥ 0.'
        }
      }
    }
    return null
  }

  async function persistVariants(targetProductId: string, existing: StoreProduct | null) {
    const existingIds = new Set((existing?.variants ?? []).map((variant) => variant.id))
    const keptIds = new Set<string>()

    for (const draft of variants) {
      const payload = {
        sku: draft.sku.trim(),
        price: Number(draft.price),
        compareAtPrice: draft.compareAtPrice.trim() ? Number(draft.compareAtPrice) : null,
        attributes: pairsToAttrs(draft.attributes),
      }
      if (draft.serverId && existingIds.has(draft.serverId)) {
        await updateVariant(draft.serverId, payload)
        keptIds.add(draft.serverId)
      } else {
        const created = await createVariant(targetProductId, {
          ...payload,
          stock: Number(draft.stock) || 0,
        })
        keptIds.add(created.id)
      }
    }

    for (const variant of existing?.variants ?? []) {
      if (!keptIds.has(variant.id)) {
        await deleteVariant(variant.id)
      }
    }
  }

  async function onSave(event: FormEvent) {
    event.preventDefault()
    setSaveError(null)
    setPlanLimitHit(false)
    const clientError = validateClient()
    if (clientError) {
      setSaveError(clientError)
      return
    }
    setSaving(true)
    try {
      if (!productId) {
        const created = await createStoreProduct({
          name: name.trim(),
          description: description.trim() || undefined,
          categoryId: categoryId || null,
          status,
          variants: variants.map((variant) => ({
            sku: variant.sku.trim(),
            price: Number(variant.price),
            compareAtPrice: variant.compareAtPrice.trim() ? Number(variant.compareAtPrice) : null,
            attributes: pairsToAttrs(variant.attributes),
            stock: Number(variant.stock) || 0,
          })),
        })
        applyProduct(created)
        toast.success('Producto creado.')
        navigate(`/tienda/productos/${created.id}`, { replace: true })
      } else {
        const previous = await getStoreProduct(productId)
        await updateStoreProduct(productId, {
          name: name.trim(),
          description: description.trim() || null,
          categoryId: categoryId || null,
          status,
        })
        await persistVariants(productId, previous)
        const refreshed = await getStoreProduct(productId)
        applyProduct(refreshed)
        toast.success('Producto guardado.')
      }
    } catch (caught) {
      if (isPlanLimitError(caught)) {
        setPlanLimitHit(true)
        setSaveError(storeErrorMessage(caught, 'Llegaste al límite del plan.'))
      } else {
        setSaveError(storeErrorMessage(caught, 'No se pudo guardar el producto.'))
      }
    } finally {
      setSaving(false)
    }
  }

  async function onDelete() {
    if (!productId) return
    const ok = await confirm({
      title: 'Eliminar producto',
      message: `¿Eliminar “${name || 'este producto'}”? Esta acción no se puede deshacer.`,
      confirmLabel: 'Eliminar',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await deleteStoreProduct(productId)
      toast.success('Producto eliminado.')
      navigate('/tienda/productos')
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo eliminar.'))
    }
  }

  async function onCreateCategory() {
    const trimmed = newCategoryName.trim()
    if (!trimmed) return
    try {
      const created = await createCategory(trimmed)
      setCategories((current) => [...current, created])
      setCategoryId(created.id)
      setCreatingCategory(false)
      setNewCategoryName('')
      toast.success('Categoría creada.')
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo crear la categoría.'))
    }
  }

  async function handleFiles(fileList: FileList | File[]) {
    setImageError(null)
    if (!productId) {
      setImageError('Guardá el producto primero para subir imágenes.')
      return
    }
    const files = Array.from(fileList)
    if (files.length === 0) return
    if (images.length + files.length > IMAGE_MAX_PER_PRODUCT) {
      setImageError(`Máximo ${IMAGE_MAX_PER_PRODUCT} imágenes por producto.`)
      return
    }
    for (const file of files) {
      const invalid = validateImageFile(file)
      if (invalid) {
        setImageError(invalid)
        return
      }
    }
    setUploading(true)
    try {
      let next = images
      for (const file of files) {
        const uploaded = await uploadProductImage(productId, file)
        next = [...next, uploaded]
      }
      setImages(next)
      toast.success(files.length === 1 ? 'Imagen subida.' : `${files.length} imágenes subidas.`)
    } catch (caught) {
      setImageError(storeErrorMessage(caught, 'No se pudo subir la imagen.'))
    } finally {
      setUploading(false)
    }
  }

  async function moveImage(index: number, direction: -1 | 1) {
    if (!productId) return
    const target = index + direction
    if (target < 0 || target >= images.length) return
    const next = [...images]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item)
    setImages(next)
    try {
      const ordered = await reorderProductImages(
        productId,
        next.map((image) => image.id),
      )
      setImages(ordered)
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo reordenar.'))
      try {
        const refreshed = await getStoreProduct(productId)
        setImages(refreshed.images)
      } catch {
        // ignore
      }
    }
  }

  async function onDeleteImage(image: StoreImage) {
    if (!productId) return
    try {
      await deleteProductImage(image.id)
      setImages((current) => current.filter((item) => item.id !== image.id))
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo borrar la imagen.'))
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault()
    setDragOver(false)
    if (event.dataTransfer.files?.length) {
      void handleFiles(event.dataTransfer.files)
    }
  }

  if (productLocked) {
    return <ProductLockedEmpty eyebrow="Tienda" title={isNew ? 'Nuevo producto' : 'Producto'} />
  }

  if (loading) {
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">{isNew ? 'Nuevo producto' : 'Producto'}</h1>
          </div>
        </div>
        <ListSkeleton rows={6} />
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">Producto</h1>
          </div>
        </div>
        <p className="form-error" role="alert">
          {loadError}
        </p>
        <Link className="btn btn-ghost" to="/tienda/productos">
          Volver a productos
        </Link>
      </div>
    )
  }

  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Tienda</p>
          <h1 className="h1">{isNew && !productId ? 'Nuevo producto' : name || 'Producto'}</h1>
          <p className="muted">
            Moneda: {currency}. Guardá con Ctrl/Cmd+S.
          </p>
        </div>
        <div className="inbox-actions">
          <Link className="btn btn-ghost" to="/tienda/productos">
            Volver
          </Link>
        </div>
      </div>

      <form id="store-product-form" className="store-editor-form" onSubmit={onSave}>
        <div className="store-editor">
          <div className="store-editor-main">
            <section className="card store-form">
              <label className="field">
                <span>Nombre</span>
                <div className="control">
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                    autoFocus={isNew}
                  />
                </div>
              </label>
              <label className="field">
                <span>Descripción</span>
                <textarea
                  className="textarea"
                  rows={5}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Detalle del producto…"
                />
              </label>
            </section>

            <section className="card">
              <div className="card-head">
                <div>
                  <p className="eyebrow">Galería</p>
                  <h2 className="h3 card-title">Imágenes</h2>
                </div>
              </div>
              {!productId ? (
                <p className="muted">Las imágenes se habilitan después del primer guardado.</p>
              ) : (
                <>
                  <div
                    className={dragOver ? 'store-dropzone is-over' : 'store-dropzone'}
                    onDragOver={(event) => {
                      event.preventDefault()
                      setDragOver(true)
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={onDrop}
                  >
                    <p>Arrastrá imágenes acá o</p>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={uploading}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {uploading ? 'Subiendo…' : 'Elegir archivos'}
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={IMAGE_ACCEPT}
                      multiple
                      hidden
                      onChange={(event) => {
                        if (event.target.files) void handleFiles(event.target.files)
                        event.target.value = ''
                      }}
                    />
                    <p className="muted field-note">JPEG, PNG o WebP · máx. 3 MB · hasta 10</p>
                  </div>
                  {imageError ? (
                    <p className="form-error" role="alert">
                      {imageError}
                    </p>
                  ) : null}
                  {images.length > 0 ? (
                    <ul className="store-image-list">
                      {images.map((image, index) => (
                        <li key={image.id} className="store-image-item">
                          {index === 0 ? (
                            <span className="tag tag-sage store-image-badge">Principal</span>
                          ) : null}
                          <img src={mediaUrl(image.url)} alt="" />
                          <div className="store-image-meta">
                            <button
                              type="button"
                              className="store-icon-btn"
                              disabled={index === 0}
                              onClick={() => void moveImage(index, -1)}
                              aria-label="Subir imagen"
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="store-icon-btn"
                              disabled={index === images.length - 1}
                              onClick={() => void moveImage(index, 1)}
                              aria-label="Bajar imagen"
                            >
                              ↓
                            </button>
                            <button
                              type="button"
                              className="store-icon-btn"
                              onClick={() => void onDeleteImage(image)}
                              aria-label="Borrar imagen"
                            >
                              ×
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </>
              )}
            </section>
          </div>

          <aside className="store-editor-side">
            <section className="card store-form">
              <label className="field">
                <span>Estado</span>
                <div className="control select">
                  <select
                    value={status}
                    onChange={(e) => setStatus(e.target.value as StoreProductStatus)}
                    aria-label="Estado del producto"
                  >
                    <option value="draft">Borrador</option>
                    <option value="active">Activo</option>
                    <option value="archived">Archivado</option>
                  </select>
                </div>
              </label>

              <label className="field">
                <span>Categoría</span>
                <div className="control select">
                  <select
                    value={categoryId}
                    onChange={(e) => setCategoryId(e.target.value)}
                    aria-label="Categoría del producto"
                  >
                    <option value="">Sin categoría</option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                </div>
              </label>

            {creatingCategory ? (
              <div className="store-inline-form">
                <div className="control">
                  <input
                    type="text"
                    value={newCategoryName}
                    onChange={(e) => setNewCategoryName(e.target.value)}
                    placeholder="Nombre de categoría"
                    autoFocus
                  />
                </div>
                <button type="button" className="btn btn-ink btn-sm" onClick={() => void onCreateCategory()}>
                  Crear
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setCreatingCategory(false)
                    setNewCategoryName('')
                  }}
                >
                  Cancelar
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setCreatingCategory(true)}
              >
                Nueva categoría
              </button>
            )}

            {saveError ? (
              <p className="form-error" role="alert">
                {saveError}
                {planLimitHit ? (
                  <>
                    {' '}
                    <Link to="/configuracion?tab=billing">Ir a Facturación</Link>
                  </>
                ) : null}
              </p>
            ) : null}

            <div className="store-side-actions">
              <button type="submit" className="btn btn-ink" disabled={saving}>
                {saving ? 'Guardando…' : 'Guardar'}
              </button>
              {productId ? (
                <button type="button" className="btn btn-ghost" onClick={() => void onDelete()}>
                  Eliminar
                </button>
              ) : null}
            </div>
          </section>
          </aside>
        </div>

        <section className="card store-variants-full">
          <div className="card-head">
            <div>
              <p className="eyebrow">Inventario</p>
              <h2 className="h3 card-title">Variantes</h2>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setVariants((current) => [...current, emptyVariant()])}
            >
              Agregar variante
            </button>
          </div>
          <div className="store-variant-list">
            {variants.map((variant) => {
              const isExisting = Boolean(variant.serverId)
              return (
                <div key={variant.localId} className="store-variant-card">
                  <div className="store-attrs">
                    {variant.attributes.map((pair, index) => (
                      <div key={index} className="store-attr-row">
                        <input
                          type="text"
                          placeholder="Nombre"
                          value={pair.key}
                          onChange={(e) => {
                            const next = [...variant.attributes]
                            next[index] = { ...pair, key: e.target.value }
                            updateVariantDraft(variant.localId, { attributes: next })
                          }}
                          aria-label="Nombre del atributo"
                        />
                        <input
                          type="text"
                          placeholder="Valor"
                          value={pair.value}
                          onChange={(e) => {
                            const next = [...variant.attributes]
                            next[index] = { ...pair, value: e.target.value }
                            updateVariantDraft(variant.localId, { attributes: next })
                          }}
                          aria-label="Valor del atributo"
                        />
                        <button
                          type="button"
                          className="store-icon-btn"
                          onClick={() => {
                            updateVariantDraft(variant.localId, {
                              attributes: variant.attributes.filter((_, i) => i !== index),
                            })
                          }}
                          aria-label="Quitar atributo"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      className="store-attr-add"
                      onClick={() =>
                        updateVariantDraft(variant.localId, {
                          attributes: [...variant.attributes, { key: '', value: '' }],
                        })
                      }
                    >
                      + atributo
                    </button>
                    {variant.attributes.length === 0 ? (
                      <span className="muted">{formatAttributes({})}</span>
                    ) : null}
                  </div>

                  <div className="store-variant-fields">
                    <label className="store-variant-field">
                      <span>SKU</span>
                      <input
                        className="store-cell-input"
                        type="text"
                        value={variant.sku}
                        onChange={(e) => updateVariantDraft(variant.localId, { sku: e.target.value })}
                        required
                        aria-label="SKU"
                      />
                    </label>
                    <label className="store-variant-field">
                      <span>Precio</span>
                      <div className="store-price-input">
                        <span className="store-price-prefix" aria-hidden="true">
                          $
                        </span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={variant.price}
                          onChange={(e) => updateVariantDraft(variant.localId, { price: e.target.value })}
                          required
                          aria-label="Precio"
                        />
                      </div>
                    </label>
                    <label className="store-variant-field">
                      <span>Tachado</span>
                      <div className="store-price-input">
                        <span className="store-price-prefix" aria-hidden="true">
                          $
                        </span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={variant.compareAtPrice}
                          onChange={(e) =>
                            updateVariantDraft(variant.localId, { compareAtPrice: e.target.value })
                          }
                          aria-label="Precio tachado"
                        />
                      </div>
                    </label>
                    <label className="store-variant-field">
                      <span>Stock</span>
                      {isExisting ? (
                        <div className="store-stock-cell">
                          <span className="store-stock">
                            {serverStocks[variant.serverId!] ?? variant.stock}
                          </span>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setAdjustVariant(variant)}
                          >
                            Ajustar
                          </button>
                        </div>
                      ) : (
                        <input
                          className="store-cell-input"
                          type="number"
                          min={0}
                          step={1}
                          value={variant.stock}
                          onChange={(e) => updateVariantDraft(variant.localId, { stock: e.target.value })}
                          aria-label="Stock inicial"
                        />
                      )}
                    </label>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm store-variant-remove"
                      disabled={variants.length <= 1}
                      onClick={() =>
                        setVariants((current) =>
                          current.filter((item) => item.localId !== variant.localId),
                        )
                      }
                    >
                      Quitar
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      </form>

      {adjustVariant?.serverId ? (
        <StockAdjustModal
          open
          variantId={adjustVariant.serverId}
          sku={adjustVariant.sku}
          productName={name || 'Producto'}
          currentStock={serverStocks[adjustVariant.serverId] ?? (Number(adjustVariant.stock) || 0)}
          onClose={() => setAdjustVariant(null)}
          onAdjusted={(result) => {
            setServerStocks((current) => ({
              ...current,
              [result.variant.id]: result.variant.stock,
            }))
            setVariants((current) =>
              current.map((variant) =>
                variant.serverId === result.variant.id
                  ? { ...variant, stock: String(result.variant.stock) }
                  : variant,
              ),
            )
            toast.success('Stock actualizado.')
          }}
        />
      ) : null}
    </div>
  )
}
