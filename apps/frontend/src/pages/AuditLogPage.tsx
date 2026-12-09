import { useEffect, useState } from 'react'
import { formatDistanceToNowStrict, parseISO } from 'date-fns'
import { es } from 'date-fns/locale'
import { Link, useSearchParams } from 'react-router-dom'
import { describeAuditAction } from '../lib/auditLabels.ts'
import { ApiError, getAuditLog, type AuditLogEntry } from '../lib/api.ts'
import { TableSkeleton } from '../components/Skeleton.tsx'

function actorName(entry: AuditLogEntry): string {
  return entry.actor?.name?.trim() || 'Sistema'
}

function whenLabel(createdAt: string): string {
  const date = parseISO(createdAt)
  if (Number.isNaN(date.getTime())) {
    return createdAt
  }
  return `hace ${formatDistanceToNowStrict(date, { locale: es })}`
}

export function AuditLogPage() {
  const [searchParams] = useSearchParams()
  const entityType = searchParams.get('entityType')?.trim() || undefined
  const entityId = searchParams.get('entityId')?.trim() || undefined
  const filtered = Boolean(entityType || entityId)

  const [entries, setEntries] = useState<AuditLogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    getAuditLog({ entityType, entityId })
      .then((data) => {
        if (!cancelled) {
          setEntries(data)
          setError(null)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setEntries([])
          setError(caught instanceof ApiError ? caught.message : 'No se pudo cargar la actividad.')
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
  }, [entityType, entityId])

  return (
    <div className="audit-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Empresa</p>
          <h1 className="h1">Actividad</h1>
          {filtered ? (
            <p className="muted">
              Historial de este elemento.{' '}
              <Link className="table-link" to="/actividad">
                Ver toda la actividad
              </Link>
            </p>
          ) : (
            <p className="muted">Quién cambió qué, y cuándo. Este historial no se edita ni se borra.</p>
          )}
        </div>
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      {!loading && !error && entries.length === 0 ? (
        <p className="muted">Todavía no hay actividad para mostrar.</p>
      ) : null}

      {loading || entries.length > 0 ? (
        <div className="card table-wrap" aria-busy={loading}>
          <table className="table">
            <thead>
              <tr>
                <th>Quién</th>
                <th>Qué pasó</th>
                <th>Cuándo</th>
              </tr>
            </thead>
            <tbody>
              {loading ? <TableSkeleton columns={3} avatarColumn /> : null}
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td>{actorName(entry)}</td>
                  <td>{describeAuditAction(entry.action, entry.metadata)}</td>
                  <td>
                    <time dateTime={entry.createdAt}>{whenLabel(entry.createdAt)}</time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  )
}
