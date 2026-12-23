import { useCallback, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  ApiError,
  getSuperAdminTenant,
  setSuperAdminTenantSuspended,
  setTenantProduct,
  updateTenantProduct,
  type ProductId,
  type ProductStatus,
  type SubscriptionStatus,
  type SuperAdminChannel,
  type SuperAdminTenantDetail,
} from '../lib/api.ts'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'

const dateFormat = new Intl.DateTimeFormat('es-AR', { dateStyle: 'medium' })

const PLAN_LABELS: Record<string, string> = {
  trial: 'Prueba',
  starter: 'Starter',
  pro: 'Pro',
}

const ROLE_LABELS = {
  admin: 'Administrador',
  agent: 'Integrante',
} as const

const CHANNEL_LABELS = {
  whatsapp: 'WhatsApp',
  email: 'Email',
  webchat: 'Chat web',
  telegram: 'Telegram',
  mercadolibre: 'Mercado Libre',
} as const

const CHANNEL_STATUS_LABELS = {
  disconnected: 'Desconectado',
  pending_qr: 'Esperando QR',
  connected: 'Conectado',
  error: 'Error',
} as const

const SUBSCRIPTION_LABELS: Record<SubscriptionStatus, string> = {
  pending: 'Pendiente',
  authorized: 'Activa',
  past_due: 'Impago',
  paused: 'Pausada',
  cancelled: 'Cancelada',
}

const TRIAL_EXTENSION_OPTIONS = [7, 14, 30] as const

const money = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  maximumFractionDigits: 0,
})

const BILLING_PRODUCT_LABELS: Record<string, string> = {
  crm: 'CRM',
  ecommerce: 'E-commerce',
}

function itemLabel(item: { product: string; plan: string }): string {
  const product = BILLING_PRODUCT_LABELS[item.product] ?? item.product
  return `${product} ${item.plan}`
}

const CATALOG_PRODUCTS: { id: ProductId; label: string }[] = [
  { id: 'crm', label: 'Kora CRM' },
  { id: 'ecommerce', label: 'Kora E-commerce' },
  { id: 'tickets', label: 'Kora Tickets' },
]

const PRODUCT_STATUS_LABELS: Record<ProductStatus, string> = {
  trialing: 'Prueba',
  active: 'Activo',
  past_due: 'Pago pendiente',
  expired: 'Vencido',
  suspended: 'Suspendido',
  canceled: 'Cancelado',
}

const PRODUCT_STATUS_OPTIONS: ProductStatus[] = [
  'trialing',
  'active',
  'past_due',
  'expired',
  'suspended',
  'canceled',
]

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

function subscriptionClass(status: SubscriptionStatus): string {
  if (status === 'authorized') {
    return 'tag tag-sage'
  }
  if (status === 'pending' || status === 'paused') {
    return 'tag tag-amber'
  }
  if (status === 'past_due') {
    return 'tag tag-red'
  }
  return 'tag tag-neutral'
}

function channelStatusClass(status: SuperAdminChannel['status']): string {
  if (status === 'connected') {
    return 'tag tag-sage'
  }
  if (status === 'error') {
    return 'tag tag-red'
  }
  if (status === 'pending_qr') {
    return 'tag tag-amber'
  }
  return 'tag tag-neutral'
}

function productStatusClass(status: ProductStatus | null): string {
  if (status === 'active') {
    return 'tag tag-sage'
  }
  if (status === 'trialing' || status === 'past_due') {
    return 'tag tag-amber'
  }
  return 'tag tag-neutral'
}

export function SuperAdminTenantDetailPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const { id } = useParams()
  const [tenant, setTenant] = useState<SuperAdminTenantDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [productBusy, setProductBusy] = useState<ProductId | null>(null)
  const [extendDays, setExtendDays] = useState<number>(14)

  const load = useCallback(async (tenantId: string) => {
    const data = await getSuperAdminTenant(tenantId)
    setTenant(data)
  }, [])

  useEffect(() => {
    if (!id) {
      setLoading(false)
      setError('No se indicó la empresa.')
      return
    }
    let cancelled = false
    setLoading(true)
    load(id)
      .then(() => {
        if (!cancelled) {
          setError(null)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setTenant(null)
          setError(caught instanceof ApiError ? caught.message : 'No se pudo cargar la empresa.')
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
  }, [id, load])

  async function toggleSuspended() {
    if (!tenant) {
      return
    }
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
    setBusy(true)
    try {
      const updated = await setSuperAdminTenantSuspended(tenant.id, next)
      setTenant({ ...tenant, suspended: updated.suspended })
      toast.success(next ? `Cuenta de ${tenant.name} suspendida.` : `Cuenta de ${tenant.name} reactivada.`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo actualizar la cuenta.')
    } finally {
      setBusy(false)
    }
  }

  async function changeProductStatus(product: ProductId, status: ProductStatus) {
    if (!tenant) {
      return
    }
    const current = (tenant.products ?? []).find((item) => item.product === product)
    if (current?.status === status) {
      return
    }
    setProductBusy(product)
    try {
      const updated = await setTenantProduct(tenant.id, product, status)
      setTenant({
        ...tenant,
        products: [
          ...(tenant.products ?? []).filter((item) => item.product !== product),
          updated,
        ],
      })
      toast.success(
        `${CATALOG_PRODUCTS.find((item) => item.id === product)?.label ?? product}: ${PRODUCT_STATUS_LABELS[status]}.`,
      )
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo actualizar el producto.')
    } finally {
      setProductBusy(null)
    }
  }

  async function extendProductTrial(product: ProductId) {
    if (!tenant) {
      return
    }
    const label = CATALOG_PRODUCTS.find((item) => item.id === product)?.label ?? product
    const accepted = await confirm({
      title: 'Extender prueba',
      message: `¿Extender ${extendDays} días la prueba de ${label} para ${tenant.name}? Si estaba vencida, vuelve a estar en prueba.`,
      confirmLabel: 'Extender',
      tone: 'primary',
    })
    if (!accepted) {
      return
    }
    setProductBusy(product)
    try {
      const updated = await updateTenantProduct(tenant.id, product, { extendTrialDays: extendDays })
      setTenant({
        ...tenant,
        products: [
          ...(tenant.products ?? []).filter((item) => item.product !== product),
          updated,
        ],
      })
      toast.success(`${label}: prueba extendida ${extendDays} días.`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo extender la prueba.')
    } finally {
      setProductBusy(null)
    }
  }

  async function toggleProductExempt(product: ProductId, next: boolean) {
    if (!tenant) {
      return
    }
    const label = CATALOG_PRODUCTS.find((item) => item.id === product)?.label ?? product
    const accepted = await confirm({
      title: next ? 'Bonificar producto' : 'Quitar bonificación',
      message: next
        ? `${label} de ${tenant.name} pasa a bonificado: nunca vence ni se suspende por falta de pago.`
        : `${label} de ${tenant.name} vuelve a vencer y suspenderse según el ciclo de cobro.`,
      confirmLabel: next ? 'Bonificar' : 'Quitar',
      tone: next ? 'primary' : 'danger',
    })
    if (!accepted) {
      return
    }
    setProductBusy(product)
    try {
      const updated = await updateTenantProduct(tenant.id, product, { billingExempt: next })
      setTenant({
        ...tenant,
        products: [
          ...(tenant.products ?? []).filter((item) => item.product !== product),
          updated,
        ],
      })
      toast.success(next ? `${label}: bonificado.` : `${label}: bonificación quitada.`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo actualizar el producto.')
    } finally {
      setProductBusy(null)
    }
  }

  return (
    <div className="page-enter">
      <div className="inbox-head">
        <div>
          <p className="superadmin-crumb">
            <Link className="link-underline" to="/superadmin">
              Empresas
            </Link>
          </p>
          <p className="eyebrow">Super Admin</p>
          <h1 className="h1">{tenant?.name ?? 'Empresa'}</h1>
        </div>
        {tenant ? (
          <div className="inbox-actions">
            <button
              type="button"
              className={tenant.suspended ? 'btn btn-ghost' : 'btn btn-danger'}
              disabled={busy}
              onClick={() => void toggleSuspended()}
            >
              {tenant.suspended ? 'Reactivar' : 'Suspender'}
            </button>
          </div>
        ) : null}
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {loading ? <p className="muted">Cargando empresa…</p> : null}

      {tenant ? (
        <div className="superadmin-stack">
          <section className="card superadmin-section">
            <div className="card-head">
              <h2 className="h2">Cuenta</h2>
            </div>
            <dl className="superadmin-facts">
              <div>
                <dt>Plan</dt>
                <dd>{planLabel(tenant.plan)}</dd>
              </div>
              <div>
                <dt>Estado</dt>
                <dd>
                  {tenant.suspended ? (
                    <span className="tag tag-red">Suspendida</span>
                  ) : (
                    <span className="tag tag-sage">Activa</span>
                  )}
                </dd>
              </div>
              <div>
                <dt>Alta</dt>
                <dd>
                  <time dateTime={tenant.createdAt}>{formatDate(tenant.createdAt)}</time>
                </dd>
              </div>
              <div>
                <dt>Fin de la prueba</dt>
                <dd>{formatDate(tenant.trialEndsAt)}</dd>
              </div>
            </dl>
          </section>

          <section className="card superadmin-section">
            <div className="card-head">
              <h2 className="h2">Usuarios</h2>
            </div>
            {tenant.users.length === 0 ? (
              <p className="muted">Esta empresa no tiene usuarios.</p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Nombre</th>
                      <th>Email</th>
                      <th>Rol</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tenant.users.map((user) => (
                      <tr key={user.id}>
                        <td>{user.name}</td>
                        <td>{user.email}</td>
                        <td>{ROLE_LABELS[user.role]}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card superadmin-section">
            <div className="card-head">
              <h2 className="h2">Productos</h2>
            </div>
            <div>
              {CATALOG_PRODUCTS.map((catalog) => {
                const entry = (tenant.products ?? []).find((item) => item.product === catalog.id)
                const status = entry?.status ?? null
                return (
                  <div key={catalog.id} className="superadmin-product-row">
                    <strong>{catalog.label}</strong>
                    <span className={productStatusClass(status)}>
                      {status ? PRODUCT_STATUS_LABELS[status] : 'Sin contratar'}
                    </span>
                    <select
                      className="input"
                      aria-label={`Estado de ${catalog.label}`}
                      value={status ?? ''}
                      disabled={productBusy === catalog.id || busy}
                      onChange={(event) => {
                        const next = event.target.value as ProductStatus
                        if (!PRODUCT_STATUS_OPTIONS.includes(next)) {
                          return
                        }
                        void changeProductStatus(catalog.id, next)
                      }}
                    >
                      {!status ? (
                        <option value="" disabled>
                          Sin contratar
                        </option>
                      ) : null}
                      {PRODUCT_STATUS_OPTIONS.map((option) => (
                        <option key={option} value={option}>
                          {PRODUCT_STATUS_LABELS[option]}
                        </option>
                      ))}
                    </select>
                    {entry?.billingExempt ? (
                      <span className="tag tag-sage">Bonificado</span>
                    ) : null}
                    {entry ? (
                      <>
                        <span className="muted">
                          Prueba hasta {formatDate(entry.trialEndsAt)}
                        </span>
                        <select
                          className="input"
                          aria-label={`Días a extender la prueba de ${catalog.label}`}
                          value={extendDays}
                          disabled={productBusy === catalog.id || busy}
                          onChange={(event) => setExtendDays(Number(event.target.value))}
                        >
                          {TRIAL_EXTENSION_OPTIONS.map((days) => (
                            <option key={days} value={days}>
                              {days} días
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={productBusy === catalog.id || busy}
                          onClick={() => void extendProductTrial(catalog.id)}
                        >
                          Extender prueba {extendDays} días
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={productBusy === catalog.id || busy}
                          onClick={() =>
                            void toggleProductExempt(catalog.id, !entry.billingExempt)
                          }
                        >
                          {entry.billingExempt ? 'Quitar bonificación' : 'Bonificado (exento)'}
                        </button>
                      </>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </section>

          <section className="card superadmin-section">
            <div className="card-head">
              <h2 className="h2">Suscripción</h2>
            </div>
            {tenant.subscription ? (
              <dl className="superadmin-facts">
                <div>
                  <dt>Estado</dt>
                  <dd>
                    <span className={subscriptionClass(tenant.subscription.status)}>
                      {SUBSCRIPTION_LABELS[tenant.subscription.status]}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>Mercado Pago</dt>
                  <dd>{tenant.subscription.mpStatus ?? '—'}</dd>
                </div>
                <div>
                  <dt>Monto mensual</dt>
                  <dd>{money.format(tenant.subscription.amount)}</dd>
                </div>
                <div>
                  <dt>Planes</dt>
                  <dd>
                    {tenant.subscription.items.length > 0
                      ? tenant.subscription.items.map(itemLabel).join(' + ')
                      : '—'}
                    {tenant.subscription.extraAgents > 0
                      ? ` + ${tenant.subscription.extraAgents} personas extra`
                      : ''}
                  </dd>
                </div>
                <div>
                  <dt>Próximo cobro / fin del período</dt>
                  <dd>{formatDate(tenant.subscription.currentPeriodEnd)}</dd>
                </div>
                <div>
                  <dt>Cancela al final</dt>
                  <dd>{tenant.subscription.cancelAtPeriodEnd ? 'Sí' : 'No'}</dd>
                </div>
                <div>
                  <dt>Email del pagador</dt>
                  <dd className="superadmin-mono">{tenant.subscription.payerEmail}</dd>
                </div>
              </dl>
            ) : (
              <p className="muted">Esta empresa no tiene una suscripción de pago.</p>
            )}
          </section>

          <section className="card superadmin-section">
            <div className="card-head">
              <h2 className="h2">Canales</h2>
            </div>
            {tenant.channels.length === 0 ? (
              <p className="muted">Esta empresa no tiene canales.</p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Tipo</th>
                      <th>Estado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tenant.channels.map((channel) => (
                      <tr key={channel.id}>
                        <td>{CHANNEL_LABELS[channel.type]}</td>
                        <td>
                          <span className={channelStatusClass(channel.status)}>
                            {CHANNEL_STATUS_LABELS[channel.status]}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      ) : null}
    </div>
  )
}
