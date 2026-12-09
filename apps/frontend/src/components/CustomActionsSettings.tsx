import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  ApiError,
  createCustomAction,
  deleteCustomAction,
  getCustomActions,
  updateCustomAction,
  type CustomAction,
  type CustomActionMethod,
} from '../lib/api.ts'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'

const METHODS: CustomActionMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

const DEFAULT_PARAMS_SCHEMA = {
  type: 'object',
  properties: {
    sku: { type: 'string', description: 'Código del producto' },
  },
  required: ['sku'],
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // El mensaje de error lo arma quien llama.
  }
  return null
}

interface ActionEditorProps {
  action: CustomAction | null
  onSaved: (action: CustomAction) => void
  onCancel: () => void
}

function ActionEditor({ action, onSaved, onCancel }: ActionEditorProps) {
  const fieldPrefix = action?.id ?? 'new-action'
  const [name, setName] = useState(action?.name ?? '')
  const [description, setDescription] = useState(action?.description ?? '')
  const [url, setUrl] = useState(action?.url ?? '')
  const [method, setMethod] = useState<CustomActionMethod>(action?.method ?? 'POST')
  const [paramsSchemaJson, setParamsSchemaJson] = useState(
    JSON.stringify(action?.paramsSchema ?? DEFAULT_PARAMS_SCHEMA, null, 2),
  )
  const [headersJson, setHeadersJson] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)

    const trimmedName = name.trim()
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(trimmedName)) {
      setError('El nombre va en minúsculas, con guiones bajos y sin espacios (ej. consultar_stock).')
      return
    }
    if (!description.trim()) {
      setError('La descripción tiene que explicarle a la IA cuándo usar esta acción.')
      return
    }
    if (!url.trim()) {
      setError('Falta la URL.')
      return
    }
    const paramsSchema = parseJsonObject(paramsSchemaJson)
    if (!paramsSchema) {
      setError('Los parámetros tienen que ser un JSON Schema válido (un objeto JSON).')
      return
    }

    let headers: Record<string, string> | undefined
    if (headersJson.trim()) {
      const parsed = parseJsonObject(headersJson)
      if (!parsed || Object.values(parsed).some((value) => typeof value !== 'string')) {
        setError('Los headers tienen que ser un objeto JSON con valores de texto.')
        return
      }
      headers = parsed as Record<string, string>
    }

    const body = {
      name: trimmedName,
      description: description.trim(),
      url: url.trim(),
      method,
      paramsSchema,
      ...(headers ? { headers } : {}),
    }

    setIsSaving(true)
    try {
      const saved = action
        ? await updateCustomAction(action.id, body)
        : await createCustomAction({ ...body })
      onSaved(saved)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo guardar la acción.')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <form className="settings-form agent-profile-editor" onSubmit={(event) => void handleSubmit(event)}>
      <h4>{action ? `Editar ${action.name}` : 'Nueva acción personalizada'}</h4>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <label htmlFor={`${fieldPrefix}-name`}>Nombre (snake_case)</label>
      <input
        id={`${fieldPrefix}-name`}
        type="text"
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="consultar_stock"
        disabled={isSaving}
      />

      <label htmlFor={`${fieldPrefix}-description`}>Descripción (cuándo debe usarla la IA)</label>
      <textarea
        id={`${fieldPrefix}-description`}
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        rows={3}
        placeholder="Consulta cuántas unidades hay en stock de un producto, dado su código (sku)."
        disabled={isSaving}
      />

      <label htmlFor={`${fieldPrefix}-url`}>URL</label>
      <input
        id={`${fieldPrefix}-url`}
        type="url"
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        placeholder="https://erp.tuempresa.com/api/stock"
        disabled={isSaving}
      />

      <label htmlFor={`${fieldPrefix}-method`}>Método HTTP</label>
      <select
        id={`${fieldPrefix}-method`}
        value={method}
        onChange={(event) => setMethod(event.target.value as CustomActionMethod)}
        disabled={isSaving}
      >
        {METHODS.map((item) => (
          <option key={item} value={item}>
            {item}
          </option>
        ))}
      </select>
      <p className="muted">
        Con GET y DELETE los parámetros viajan en la URL; con los demás, como JSON en el cuerpo.
      </p>

      <label htmlFor={`${fieldPrefix}-params`}>Parámetros que espera (JSON Schema)</label>
      <textarea
        id={`${fieldPrefix}-params`}
        value={paramsSchemaJson}
        onChange={(event) => setParamsSchemaJson(event.target.value)}
        rows={10}
        disabled={isSaving}
        className="json-textarea"
      />

      <label htmlFor={`${fieldPrefix}-headers`}>
        Headers fijos (JSON, opcional)
      </label>
      <textarea
        id={`${fieldPrefix}-headers`}
        value={headersJson}
        onChange={(event) => setHeadersJson(event.target.value)}
        rows={3}
        placeholder={'{ "X-Api-Key": "tu-clave" }'}
        disabled={isSaving}
        className="json-textarea"
      />
      <p className="muted">
        {action && action.headerNames.length > 0
          ? `Headers guardados: ${action.headerNames.join(', ')}. Por seguridad no se muestran sus valores; dejá este campo vacío para conservarlos o pegá un JSON nuevo para reemplazarlos.`
          : 'Se envían en cada llamada (ej. una API key de tu sistema). Una vez guardados no se vuelven a mostrar.'}
      </p>

      <div className="agent-profile-editor-actions">
        <button type="submit" className="btn btn-ink" disabled={isSaving}>
          {isSaving ? 'Guardando…' : action ? 'Guardar acción' : 'Crear acción'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={isSaving}>
          Cancelar
        </button>
      </div>
    </form>
  )
}

export function CustomActionsSettings() {
  const toast = useToast()
  const confirm = useConfirm()
  const [actions, setActions] = useState<CustomAction[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    getCustomActions()
      .then((data) => {
        if (!cancelled) {
          setActions(data)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(
            caught instanceof ApiError ? caught.message : 'No se pudieron cargar las acciones.',
          )
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handleSaved = useCallback((saved: CustomAction) => {
    setActions((current) => {
      const exists = current.some((item) => item.id === saved.id)
      const next = exists
        ? current.map((item) => (item.id === saved.id ? saved : item))
        : [...current, saved]
      return next.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    })
    setEditingId(null)
    setIsCreating(false)
    toast.success(editingId ? 'Acción actualizada.' : 'Acción creada.')
  }, [editingId, toast])

  async function handleDelete(action: CustomAction) {
    const accepted = await confirm({
      title: 'Borrar acción',
      message: `¿Borrar la acción “${action.name}”?`,
      confirmLabel: 'Borrar',
      tone: 'danger',
    })
    if (!accepted) {
      return
    }
    setError(null)
    setBusyId(action.id)
    try {
      await deleteCustomAction(action.id)
      setActions((current) => current.filter((item) => item.id !== action.id))
      if (editingId === action.id) {
        setEditingId(null)
      }
      toast.success(`Acción borrada: ${action.name}`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo borrar la acción.')
    } finally {
      setBusyId(null)
    }
  }

  const editingAction = actions.find((item) => item.id === editingId) ?? null

  return (
    <div className="card settings-section">
      <h3 className="h3">Acciones personalizadas</h3>
      <p className="muted">
        Acciones propias que la IA puede ejecutar llamando a un sistema tuyo (por ejemplo, consultar
        stock en tu ERP). La IA elige cuál usar y con qué datos, y sigue la conversación con la
        respuesta. Las pueden usar los asistentes que tengan las acciones activadas.
      </p>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      {isLoading ? (
        <p className="muted">Cargando acciones…</p>
      ) : actions.length === 0 ? (
        <p className="muted">Todavía no hay acciones personalizadas.</p>
      ) : (
        <ul className="agent-profile-list">
          {actions.map((action) => (
            <li key={action.id} className="agent-profile-card">
              <div className="agent-profile-card-main">
                <strong>{action.name}</strong>
                <span className="tag tag-neutral">{action.method}</span>
                <span className="muted">{action.description}</span>
              </div>
              <div className="agent-profile-card-actions">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setIsCreating(false)
                    setEditingId(action.id)
                  }}
                  disabled={busyId === action.id}
                >
                  Editar
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void handleDelete(action)}
                  disabled={busyId === action.id}
                >
                  Borrar
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {!isLoading && !isCreating && !editingAction ? (
        <button
          type="button"
          className="btn btn-ink"
          onClick={() => {
            setEditingId(null)
            setIsCreating(true)
          }}
        >
          Crear acción
        </button>
      ) : null}

      {isCreating ? (
        <ActionEditor
          key="new-action"
          action={null}
          onSaved={handleSaved}
          onCancel={() => setIsCreating(false)}
        />
      ) : null}
      {editingAction ? (
        <ActionEditor
          key={editingAction.id}
          action={editingAction}
          onSaved={handleSaved}
          onCancel={() => setEditingId(null)}
        />
      ) : null}
    </div>
  )
}
