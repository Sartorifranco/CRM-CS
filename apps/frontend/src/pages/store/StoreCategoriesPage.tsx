import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { TableSkeleton } from '../../components/Skeleton.tsx'
import { useConfirm } from '../../components/ConfirmDialog.tsx'
import { useToast } from '../../context/ToastContext.tsx'
import {
  createCategory,
  deleteCategory,
  getCategories,
  isProductNotEnabledError,
  updateCategory,
  type StoreCategory,
} from '../../lib/api.ts'
import { ProductLockedEmpty, storeErrorMessage } from './storeShared.tsx'

export function StoreCategoriesPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const [categories, setCategories] = useState<StoreCategory[]>([])
  const [loading, setLoading] = useState(true)
  const [productLocked, setProductLocked] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const list = await getCategories()
    setCategories([...list].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name)))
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
            setError(storeErrorMessage(caught, 'No se pudieron cargar las categorías.'))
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

  async function onCreate(event: FormEvent) {
    event.preventDefault()
    const name = newName.trim()
    if (!name) return
    setCreating(true)
    try {
      await createCategory(name)
      setNewName('')
      await load()
      toast.success('Categoría creada.')
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo crear la categoría.'))
    } finally {
      setCreating(false)
    }
  }

  async function onRename(category: StoreCategory) {
    const name = editingName.trim()
    if (!name || name === category.name) {
      setEditingId(null)
      return
    }
    setBusyId(category.id)
    try {
      await updateCategory(category.id, { name })
      await load()
      setEditingId(null)
      toast.success('Categoría renombrada.')
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo renombrar.'))
    } finally {
      setBusyId(null)
    }
  }

  async function onDelete(category: StoreCategory) {
    const ok = await confirm({
      title: 'Borrar categoría',
      message: `¿Borrar “${category.name}”? Los productos no se borran.`,
      confirmLabel: 'Borrar',
      tone: 'danger',
    })
    if (!ok) return
    setBusyId(category.id)
    try {
      await deleteCategory(category.id)
      setCategories((current) => current.filter((item) => item.id !== category.id))
      toast.success('Categoría borrada.')
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo borrar.'))
    } finally {
      setBusyId(null)
    }
  }

  async function move(category: StoreCategory, direction: -1 | 1) {
    const index = categories.findIndex((item) => item.id === category.id)
    const swapWith = categories[index + direction]
    if (!swapWith) return
    setBusyId(category.id)
    try {
      await Promise.all([
        updateCategory(category.id, { position: swapWith.position }),
        updateCategory(swapWith.id, { position: category.position }),
      ])
      await load()
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo reordenar.'))
    } finally {
      setBusyId(null)
    }
  }

  if (productLocked) {
    return <ProductLockedEmpty eyebrow="Tienda" title="Categorías" />
  }

  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Tienda</p>
          <h1 className="h1">Categorías</h1>
          <p className="muted">Organizá el catálogo. El orden se refleja en la tienda pública.</p>
        </div>
      </div>

      <section className="card">
        <form className="store-inline-form" onSubmit={onCreate}>
          <div className="control">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Nueva categoría"
              aria-label="Nombre de la nueva categoría"
            />
          </div>
          <button type="submit" className="btn btn-ink" disabled={creating || !newName.trim()}>
            {creating ? 'Agregando…' : 'Agregar'}
          </button>
        </form>
      </section>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="card table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Nombre</th>
              <th>Productos</th>
              <th>Orden</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <TableSkeleton columns={4} rows={4} />
            ) : categories.length === 0 ? (
              <tr>
                <td colSpan={4}>
                  <p className="muted">Todavía no hay categorías. Creá la primera arriba.</p>
                </td>
              </tr>
            ) : (
              categories.map((category, index) => (
                <tr key={category.id}>
                  <td>
                    {editingId === category.id ? (
                      <form
                        className="store-inline-form"
                        onSubmit={(event) => {
                          event.preventDefault()
                          void onRename(category)
                        }}
                      >
                        <div className="control">
                          <input
                            type="text"
                            value={editingName}
                            onChange={(e) => setEditingName(e.target.value)}
                            autoFocus
                            onBlur={() => void onRename(category)}
                          />
                        </div>
                      </form>
                    ) : (
                      <button
                        type="button"
                        className="store-linkish"
                        onClick={() => {
                          setEditingId(category.id)
                          setEditingName(category.name)
                        }}
                      >
                        {category.name}
                      </button>
                    )}
                  </td>
                  <td>{category.productCount}</td>
                  <td>
                    <div className="store-order-btns">
                      <button
                        type="button"
                        className="store-icon-btn"
                        disabled={busyId === category.id || index === 0}
                        onClick={() => void move(category, -1)}
                        aria-label="Subir"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="store-icon-btn"
                        disabled={busyId === category.id || index === categories.length - 1}
                        onClick={() => void move(category, 1)}
                        aria-label="Bajar"
                      >
                        ↓
                      </button>
                    </div>
                  </td>
                  <td className="store-row-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={busyId === category.id}
                      onClick={() => void onDelete(category)}
                    >
                      Borrar
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
    </div>
  )
}
