import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { InitialsAvatar } from '../components/InitialsAvatar.tsx'
import { TableSkeleton } from '../components/Skeleton.tsx'
import {
  ApiError,
  getSuperAdminTenants,
  setSuperAdminTenantSuspended,
  type SubscriptionStatus,
  type SuperAdminTenantSummary,
} from '../lib/api.ts'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'

const dateFormat = new Intl.DateTimeFormat('es-AR', { dateStyle: 'medium' })

const PLAN_LABELS: Record<string, string> = {
  trial: 'Prueba',
  starter: 'Starter',
  pro: 'Pro',
}

const SUBSCRIPTION_LABELS: Record<SubscriptionStatus, string> = {
  pending: 'Pendiente',
  authorized: 'Activa',
  past_due: 'Impago',
  paused: 'Pausada',
  cancelled: 'Cancelada',
}

const PRODUCT_SHORT_LABEL: Record<string, string> = {
  crm: 'CRM',
  ecommerce: 'Tienda',
  tickets: 'Tickets',
}

function formatDate(value: string | null): string {
  if (!value) {
    return '—'
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }
  return dateFormat.format(date)
}

function planLabel(plan: string): string {
  return PLAN_LABELS[plan] ?? plan
}

function subscriptionBadge(status: SubscriptionStatus | null): { className: string; label: string } {
  if (!status) {
    return { className: 'tag tag-neutral', label: 'Sin suscripción' }
  }
  const label = SUBSCRIPTION_LABELS[status] ?? status
  if (status === 'authorized') {
    return { className: 'tag tag-sage', label }
  }
  if (status === 'pending' || status === 'paused') {
    return { className: 'tag tag-amber', label }
  }
  if (status === 'past_due') {
    return { className: 'tag tag-red', label }
  }
  return { className: 'tag tag-neutral', label }
}

export function SuperAdminTenantsPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const [tenants, setTenants] = useState<SuperAdminTenantSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const data = await getSuperAdminTenants()
    setTenants(data)
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    load()
      .then(() => {
        if (!cancelled) {
          setError(null)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar las empresas.')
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
  }, [load])

  async function toggleSuspended(tenant: SuperAdminTenantSummary) {
    const next = !tenant.suspended
    const question = next
      ? `¿Suspender la cuenta de “${tenant.name}”? Los usuarios de esa empresa no van a poder usar Kora hasta que la reactives.`
      : `¿Reactivar la cuenta de “${tenant.name}”? Van a volver a poder usar Kora.`
    const accepted = await confirm({
      title: next ? 'Suspender cuenta' : 'Reactivar cuenta',
      message: question,
      confirmLabel: next ? 'Suspender' : 'Reactivar',
      tone: next ? 'danger' : 'primary',
    })
    if (!accepted) {
      return
    }
    setBusyId(tenant.id)
    try {
      const updated = await setSuperAdminTenantSuspended(tenant.id, next)
      setTenants((current) =>
        current.map((item) => (item.id === updated.id ? { ...item, suspended: updated.suspended } : item)),
      )
      toast.success(next ? `Cuenta de ${tenant.name} suspendida.` : `Cuenta de ${tenant.name} reactivada.`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo actualizar la cuenta.')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Super Admin</p>
          <h1 className="h1">Empresas</h1>
          <p className="muted">Todas las cuentas que usan Kora.</p>
        </div>
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      {!loading && !error && tenants.length === 0 ? (
        <p className="muted">Todavía no hay empresas.</p>
      ) : null}

      {loading || tenants.length > 0 ? (
        <div className="card table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Nombre</th>
                <th>Plan</th>
                <th>Productos</th>
                <th>Suscripción</th>
                <th>Cuenta</th>
                <th>Alta</th>
                <th className="num">Usuarios</th>
                <th className="num">Conversaciones</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {loading ? <TableSkeleton columns={9} avatarColumn /> : null}
              {tenants.map((tenant) => {
                const subscription = subscriptionBadge(tenant.subscriptionStatus)
                return (
                  <tr key={tenant.id}>
                    <td>
                      <span className="person-line">
                        <InitialsAvatar name={tenant.name} seed={tenant.id} size="sm" />
                        <Link className="table-link" to={`/superadmin/tenant/${tenant.id}`}>
                          {tenant.name}
                        </Link>
                      </span>
                    </td>
                    <td>{planLabel(tenant.plan)}</td>
                    <td>
                      <span className="superadmin-products">
                        {(tenant.products ?? []).map((product) => (
                          <span key={product} className="tag tag-neutral">
                            {PRODUCT_SHORT_LABEL[product] ?? product}
                          </span>
                        ))}
                      </span>
                    </td>
                    <td>
                      <span className={subscription.className}>{subscription.label}</span>
                    </td>
                    <td>
                      {tenant.suspended ? (
                        <span className="tag tag-red">Suspendida</span>
                      ) : (
                        <span className="tag tag-sage">Activa</span>
                      )}
                    </td>
                    <td>
                      <time dateTime={tenant.createdAt}>{formatDate(tenant.createdAt)}</time>
                    </td>
                    <td className="num">{tenant.userCount}</td>
                    <td className="num">{tenant.conversationCount}</td>
                    <td className="superadmin-actions">
                      <button
                        type="button"
                        className={tenant.suspended ? 'btn btn-ghost btn-sm' : 'btn btn-danger btn-sm'}
                        disabled={busyId === tenant.id}
                        onClick={() => void toggleSuspended(tenant)}
                      >
                        {tenant.suspended ? 'Reactivar' : 'Suspender'}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  )
}
