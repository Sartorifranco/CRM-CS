import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Modal } from '../components/Modal.tsx'
import { TagChip } from '../components/TagChip.tsx'
import { ContactImportModal } from '../components/ContactImportModal.tsx'
import { useToast } from '../context/ToastContext.tsx'
import {
  ApiError,
  createContact,
  getTags,
  searchContacts,
  type ContactInput,
  type ContactListItem,
  type ContactSearchResult,
  type Tag,
} from '../lib/api.ts'
import { contactDisplayName, formatPhone } from '../lib/contactLabel.ts'

const PAGE_SIZE = 25

export function ContactsPage() {
  const toast = useToast()
  const [searchParams, setSearchParams] = useSearchParams()
  const [contacts, setContacts] = useState<ContactListItem[]>([])
  const [tags, setTags] = useState<Tag[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [createLoading, setCreateLoading] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [duplicateContactId, setDuplicateContactId] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [createForm, setCreateForm] = useState<Required<ContactInput>>({
    name: '',
    phone: '',
    email: '',
    notes: '',
    tagIds: [],
  })
  const [createTouched, setCreateTouched] = useState<Record<keyof ContactInput, boolean>>({
    name: false,
    phone: false,
    email: false,
    notes: false,
    tagIds: false,
  })
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const createNameRef = useRef<HTMLInputElement>(null)

  const q = searchParams.get('q') ?? ''
  const tagId = searchParams.get('tag') ?? ''
  const [searchText, setSearchText] = useState(q)

  useEffect(() => () => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
  }, [])

  function updateParams(nextQ: string, nextTag: string) {
    const params: Record<string, string> = {}
    if (nextQ.trim()) params.q = nextQ.trim()
    if (nextTag) params.tag = nextTag
    setSearchParams(params, { replace: true })
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    searchContacts({ q: q || undefined, tagId: tagId || undefined, limit: PAGE_SIZE })
      .then((data: ContactSearchResult) => {
        if (!cancelled) {
          setContacts(data.items)
          setNextCursor(data.nextCursor)
          setHasMore(!!data.nextCursor)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar los contactos.')
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [q, tagId, reloadKey])

  useEffect(() => {
    let cancelled = false
    getTags()
      .then((data) => {
        if (!cancelled) {
          setTags(data)
        }
      })
      .catch(() => {
        // Silencioso: los tags son opcionales para el filtro y el modal.
      })
    return () => {
      cancelled = true
    }
  }, [])

  function loadMore() {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    searchContacts({ q: q || undefined, tagId: tagId || undefined, limit: PAGE_SIZE, cursor: nextCursor })
      .then((data: ContactSearchResult) => {
        setContacts((current) => [...current, ...data.items])
        setNextCursor(data.nextCursor)
        setHasMore(!!data.nextCursor)
      })
      .catch((caught: unknown) => {
        toast.error(caught instanceof ApiError ? caught.message : 'No se pudieron cargar más contactos.')
      })
      .finally(() => {
        setLoadingMore(false)
      })
  }

  function onSearchChange(value: string) {
    setSearchText(value)
    if (debounceRef.current) {
      clearTimeout(debounceRef.current)
    }
    debounceRef.current = setTimeout(() => {
      updateParams(value, tagId)
    }, 300)
  }

  function onTagChange(value: string) {
    updateParams(searchText, value)
  }

  function clearFilters() {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    setSearchText('')
    setSearchParams({}, { replace: true })
  }

  function openCreateModal() {
    setCreateForm({ name: '', phone: '', email: '', notes: '', tagIds: [] })
    setCreateTouched({ name: false, phone: false, email: false, notes: false, tagIds: false })
    setCreateError(null)
    setDuplicateContactId(null)
    setCreateOpen(true)
  }

  function closeCreateModal() {
    setCreateOpen(false)
  }

  function handleCreateChange<K extends keyof ContactInput>(field: K, value: ContactInput[K]) {
    setCreateForm((prev) => ({ ...prev, [field]: value }))
  }

  function handleCreateBlur(field: keyof ContactInput) {
    setCreateTouched((prev) => ({ ...prev, [field]: true }))
  }

  function validateCreateForm(): boolean {
    const { name, phone, email } = createForm
    if (!name.trim()) return false
    if (!phone.trim() && !email.trim()) return false
    return true
  }

  async function handleCreateSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (!validateCreateForm()) {
      setCreateTouched({ name: true, phone: true, email: true, notes: true, tagIds: true })
      return
    }
    setCreateLoading(true)
    setCreateError(null)
    setDuplicateContactId(null)
    try {
      const newContact = await createContact({
        name: createForm.name.trim(),
        ...(createForm.phone.trim() ? { phone: createForm.phone.trim() } : {}),
        ...(createForm.email.trim() ? { email: createForm.email.trim() } : {}),
        ...(createForm.notes.trim() ? { notes: createForm.notes.trim() } : {}),
        tagIds: createForm.tagIds,
      })
      setContacts((current) => [newContact, ...current])
      toast.success('Contacto creado.')
      closeCreateModal()
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        const contactId = caught.body?.contactId
        setDuplicateContactId(typeof contactId === 'string' ? contactId : null)
        setCreateError('Ya existe un contacto con ese teléfono o email.')
      } else {
        setCreateError(caught instanceof ApiError ? caught.message : 'No se pudo crear el contacto.')
      }
    } finally {
      setCreateLoading(false)
    }
  }

  const hasFilters = q.trim() !== '' || tagId !== ''

  return (
    <div className="page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Clientes</p>
          <h1 className="h1">Contactos</h1>
        </div>
        <div className="inbox-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setImportOpen(true)}>
            Importar CSV
          </button>
          <button type="button" className="btn btn-ink btn-sm" onClick={openCreateModal}>
            Nuevo contacto
          </button>
        </div>
      </div>

      <div className="filters" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }}>
        <label className="field filters-search">
          <span>Buscar</span>
          <div className="control">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#6E6A5B" strokeWidth="2" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3.5-3.5" />
            </svg>
            <input
              type="search"
              value={searchText}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Buscá por nombre, teléfono o email"
            />
          </div>
        </label>
        <label className="field">
          <span>Etiqueta</span>
          <div className="control select">
            <select value={tagId} onChange={(e) => onTagChange(e.target.value)}>
              <option value="">Todas las etiquetas</option>
              {tags.map((tag) => (
                <option key={tag.id} value={tag.id}>{tag.name}</option>
              ))}
            </select>
          </div>
        </label>
        {hasFilters ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={clearFilters}>
            Limpiar filtros
          </button>
        ) : (
          <span />
        )}
      </div>

      {error ? (
        <div className="card" style={{ padding: '16px' }}>
          <p className="form-error" role="alert">{error}</p>
          <button type="button" className="btn btn-ink btn-sm" onClick={() => setReloadKey((key) => key + 1)}>
            Reintentar
          </button>
        </div>
      ) : null}

      {loading && contacts.length === 0 ? <p className="muted">Cargando…</p> : null}

      {!loading && !error && contacts.length === 0 ? (
        <div className="card empty-state-message">
          {hasFilters ? (
            <p>No hay contactos que coincidan.</p>
          ) : (
            <>
              <p>Todavía no hay contactos. Se crean solos cuando alguien te escribe, o podés cargarlos a mano o importar un CSV.</p>
              <button type="button" className="btn btn-ink btn-sm" onClick={openCreateModal} style={{ marginTop: '12px' }}>
                Crear primer contacto
              </button>
            </>
          )}
        </div>
      ) : null}

      {contacts.length > 0 ? (
        <div className="card table-wrap">
          <table className="table table-cards">
            <thead>
              <tr>
                <th>Nombre</th>
                <th>Teléfono</th>
                <th>Email</th>
                <th>Etiquetas</th>
                <th>Último mensaje</th>
              </tr>
            </thead>
            <tbody>
              {contacts.map((contact) => (
                <tr key={contact.id}>
                  <td data-label="Nombre">
                    <Link className="table-link" to={`/contactos/${contact.id}`}>
                      {contactDisplayName(contact, contact.channelType)}
                    </Link>
                  </td>
                  <td data-label="Teléfono">{contact.phone ? formatPhone(contact.phone) : '—'}</td>
                  <td data-label="Email">{contact.email ?? '—'}</td>
                  <td data-label="Etiquetas">
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                      {contact.tags.map((tag) => (
                        <TagChip key={tag.id} name={tag.name} color={tag.color} />
                      ))}
                    </div>
                    {contact.tags.length === 0 && <span className="muted">—</span>}
                  </td>
                  <td data-label="Último mensaje">
                    {contact.lastMessageAt ? new Date(contact.lastMessageAt).toLocaleDateString('es-AR') : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {hasMore && (
            <div style={{ padding: '16px', textAlign: 'center' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={loadMore}
                disabled={loadingMore}
              >
                {loadingMore ? 'Cargando…' : 'Cargar más'}
              </button>
            </div>
          )}
        </div>
      ) : null}

      <ContactImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={() => setReloadKey((key) => key + 1)}
      />

      <Modal
        open={createOpen}
        title="Nuevo contacto"
        onClose={closeCreateModal}
        initialFocusRef={createNameRef}
      >
        <form onSubmit={handleCreateSubmit}>
          <label className="field" style={{ display: 'block', marginBottom: '12px' }}>
            <span>Nombre *</span>
            <div className="control">
              <input
                ref={createNameRef}
                type="text"
                value={createForm.name}
                onChange={(e) => handleCreateChange('name', e.target.value)}
                onBlur={() => handleCreateBlur('name')}
                required
                autoComplete="name"
              />
            </div>
          </label>
          {createTouched.name && !createForm.name.trim() && <p className="form-error">El nombre es obligatorio.</p>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginBottom: '12px' }}>
            <label className="field">
              <span>Teléfono</span>
              <div className="control">
                <input
                  type="tel"
                  value={createForm.phone}
                  onChange={(e) => handleCreateChange('phone', e.target.value)}
                  onBlur={() => handleCreateBlur('phone')}
                  autoComplete="tel"
                  placeholder="+54 9 11 1234-5678"
                />
              </div>
            </label>
            <label className="field">
              <span>Email</span>
              <div className="control">
                <input
                  type="email"
                  value={createForm.email}
                  onChange={(e) => handleCreateChange('email', e.target.value)}
                  onBlur={() => handleCreateBlur('email')}
                  autoComplete="email"
                  placeholder="cliente@ejemplo.com"
                />
              </div>
            </label>
          </div>
          {(createTouched.phone || createTouched.email) && !createForm.phone.trim() && !createForm.email.trim() && (
            <p className="form-error">Ingresá al menos un teléfono o un email.</p>
          )}
          <label className="field" style={{ display: 'block', marginBottom: '12px' }}>
            <span>Notas</span>
            <textarea
              className="textarea"
              value={createForm.notes}
              onChange={(e) => handleCreateChange('notes', e.target.value)}
              rows={3}
              placeholder="Información adicional…"
            />
          </label>
          <div className="field">
            <span>Etiquetas</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              {tags.map((tag) => (
                <label key={tag.id} style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={createForm.tagIds.includes(tag.id)}
                    onChange={(e) => {
                      if (e.target.checked) {
                        handleCreateChange('tagIds', [...createForm.tagIds, tag.id])
                      } else {
                        handleCreateChange('tagIds', createForm.tagIds.filter((id) => id !== tag.id))
                      }
                    }}
                  />
                  <TagChip name={tag.name} color={tag.color} />
                </label>
              ))}
              {tags.length === 0 && <span className="muted">No hay etiquetas creadas.</span>}
            </div>
          </div>
          {createError && (
            <p className="form-error" role="alert">
              {createError}{' '}
              {duplicateContactId ? (
                <Link className="table-link" to={`/contactos/${duplicateContactId}`} onClick={closeCreateModal}>
                  Ver contacto
                </Link>
              ) : null}
            </p>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={closeCreateModal} disabled={createLoading}>
              Cancelar
            </button>
            <button type="submit" className="btn btn-ink btn-sm" disabled={createLoading}>
              {createLoading ? 'Guardando…' : 'Guardar'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
