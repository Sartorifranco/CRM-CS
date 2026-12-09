import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useConfirm } from './ConfirmDialog.tsx'
import { useToast } from '../context/ToastContext.tsx'
import {
  ApiError,
  cancelBilling,
  changeBilling,
  getBillingPlans,
  getBillingStatus,
  quoteBilling,
  subscribeBilling,
  type BillingPlan,
  type BillingPlansResponse,
  type BillingProductId,
  type BillingQuote,
  type BillingStatus,
  type BillingStatusProduct,
  type BillingSubscribeBody,
} from '../lib/api.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const PENDING_POLL_MS = 10_000
const PENDING_POLL_MAX_MS = 3 * 60 * 1000
const MAX_EXTRA_AGENTS = 20

const money = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  maximumFractionDigits: 0,
})

function formatDate(iso: string): string {
  return new Intl.DateTimeFormat('es-AR', { dateStyle: 'long' }).format(new Date(iso))
}

function daysLeft(iso: string | null | undefined): number | null {
  if (!iso) return null
  const ends = new Date(iso).getTime()
  if (!Number.isFinite(ends)) return null
  return Math.ceil((ends - Date.now()) / DAY_MS)
}

function daysLabel(days: number): string {
  if (days <= 0) return 'hoy'
  if (days === 1) return '1 día'
  return `${days} días`
}

function productStatusBadge(product: BillingStatusProduct): { label: string; className: string } {
  if (product.billingExempt) {
    return { label: 'Bonificado', className: 'tag tag-sage' }
  }
  switch (product.status) {
    case 'trialing': {
      const left = daysLeft(product.trialEndsAt)
      const when = left === null ? '' : ` · ${daysLabel(left)}`
      return { label: `Prueba${when}`, className: 'tag tag-amber' }
    }
    case 'active':
      return { label: 'Activo', className: 'tag tag-sage' }
    case 'past_due': {
      const left = daysLeft(product.graceEndsAt)
      const when = left === null ? '' : ` · gracia ${daysLabel(left)}`
      return { label: `Pago vencido${when}`, className: 'tag tag-red' }
    }
    case 'expired':
      return { label: 'Vencido', className: 'tag tag-neutral' }
    case 'suspended':
      return { label: 'Suspendido', className: 'tag tag-red' }
    case 'canceled':
      return { label: 'Cancelado', className: 'tag tag-neutral' }
    default:
      return { label: product.status, className: 'tag tag-neutral' }
  }
}

function limitsForCatalog(plan: BillingPlan, product: BillingProductId): string {
  const parts: string[] = []
  if (typeof plan.limits.agents === 'number') {
    parts.push(
      plan.limits.agents === 1 ? '1 persona del equipo' : `Hasta ${plan.limits.agents} personas del equipo`,
    )
  }
  if (typeof plan.limits.aiConversations === 'number') {
    parts.push(`${plan.limits.aiConversations.toLocaleString('es-AR')} conversaciones IA/mes`)
  }
  if (typeof plan.limits.products === 'number') {
    parts.push(`Hasta ${plan.limits.products} productos`)
  } else if (product === 'ecommerce') {
    parts.push('Productos ilimitados')
  }
  return parts.join(' · ') || 'Según plan'
}

function isSubscriptionPending(status: BillingStatus): boolean {
  const sub = status.subscription
  if (!sub) return false
  return sub.status === 'pending' || sub.mpStatus === 'pending'
}

function isSubscriptionActive(status: BillingStatus): boolean {
  const sub = status.subscription
  if (!sub) return false
  if (isSubscriptionPending(status)) return false
  return (
    sub.status === 'active' ||
    sub.status === 'authorized' ||
    sub.mpStatus === 'authorized'
  )
}

function usageRatio(used: number, limit: number | null): number | null {
  if (limit === null || limit <= 0) return null
  return Math.min(1, used / limit)
}

function usageTone(ratio: number | null): 'ok' | 'warn' | 'full' {
  if (ratio === null) return 'ok'
  if (ratio >= 1) return 'full'
  if (ratio >= 0.8) return 'warn'
  return 'ok'
}

function UsageBar({
  label,
  used,
  limit,
}: {
  label: string
  used: number
  limit: number | null
}) {
  const ratio = usageRatio(used, limit)
  const tone = usageTone(ratio)
  const limitLabel = limit === null ? 'ilimitado' : String(limit)
  const pct = ratio === null ? 0 : Math.round(ratio * 100)
  return (
    <div className={`billing-usage-row is-${tone}`}>
      <div className="billing-usage-meta">
        <span>{label}</span>
        <span className="muted">
          {used} / {limitLabel}
          {tone === 'warn' ? ' · cerca del límite' : null}
          {tone === 'full' ? ' · sin cupo' : null}
        </span>
      </div>
      {ratio !== null ? (
        <div className="billing-usage-bar" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </div>
      ) : null}
    </div>
  )
}

function defaultSelections(
  plans: BillingPlansResponse,
  status: BillingStatus,
): Record<string, string> {
  const next: Record<string, string> = {}
  for (const product of status.products) {
    const catalog = plans.products.find((entry) => entry.product === product.product)
    if (!catalog || catalog.plans.length === 0) continue
    const fromSub = status.subscription?.items.find((item) => item.product === product.product)
    const preferred = product.plan || fromSub?.plan || null
    const match = preferred
      ? catalog.plans.find((plan) => plan.id === preferred)
      : null
    next[product.product] = match?.id ?? catalog.plans[0].id
  }
  return next
}

function buildBody(
  selections: Record<string, string>,
  status: BillingStatus,
  extraAgents: number,
): BillingSubscribeBody {
  const items = status.products
    .filter((product) => selections[product.product])
    .map((product) => ({
      product: product.product,
      plan: selections[product.product],
    }))
  return { items, extraAgents: Math.max(0, Math.min(MAX_EXTRA_AGENTS, extraAgents)) }
}

export function BillingSettings() {
  const confirm = useConfirm()
  const toast = useToast()

  const [plans, setPlans] = useState<BillingPlansResponse | null>(null)
  const [status, setStatus] = useState<BillingStatus | null>(null)
  const [selections, setSelections] = useState<Record<string, string>>({})
  const [extraAgents, setExtraAgents] = useState(0)
  const [quote, setQuote] = useState<BillingQuote | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [quoting, setQuoting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<'subscribe' | 'change' | 'cancel' | null>(null)
  const pollStartedAt = useRef<number | null>(null)
  const seeded = useRef(false)

  const load = useCallback(async (opts?: { quiet?: boolean }) => {
    if (!opts?.quiet) {
      setLoading(true)
    }
    setError(null)
    try {
      const [plansRes, statusRes] = await Promise.all([getBillingPlans(), getBillingStatus()])
      setPlans(plansRes)
      setStatus(statusRes)
      if (!seeded.current) {
        setSelections(defaultSelections(plansRes, statusRes))
        setExtraAgents(statusRes.subscription?.extraAgents ?? 0)
        seeded.current = true
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo cargar la facturación.')
    } finally {
      if (!opts?.quiet) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const pending = status ? isSubscriptionPending(status) : false
  const active = status ? isSubscriptionActive(status) : false
  // Cancelada pero con acceso hasta el fin del período pago (tras el sync deja de figurar activa).
  const accessUntil =
    status?.subscription?.cancelAtPeriodEnd &&
    status.subscription.currentPeriodEnd &&
    new Date(status.subscription.currentPeriodEnd).getTime() > Date.now() &&
    status.products.some((product) => ['trialing', 'active', 'past_due'].includes(product.status))
      ? status.subscription.currentPeriodEnd
      : null

  useEffect(() => {
    if (!pending) {
      pollStartedAt.current = null
      return
    }
    if (pollStartedAt.current === null) {
      pollStartedAt.current = Date.now()
    }
    const timer = window.setInterval(() => {
      const started = pollStartedAt.current ?? Date.now()
      if (Date.now() - started > PENDING_POLL_MAX_MS) {
        window.clearInterval(timer)
        return
      }
      void load({ quiet: true })
    }, PENDING_POLL_MS)
    return () => window.clearInterval(timer)
  }, [pending, load])

  const body = useMemo(() => {
    if (!status) return null
    return buildBody(selections, status, extraAgents)
  }, [selections, status, extraAgents])

  useEffect(() => {
    if (!body || body.items.length === 0) {
      setQuote(null)
      return
    }
    let cancelled = false
    setQuoting(true)
    setQuoteError(null)
    const timer = window.setTimeout(() => {
      quoteBilling(body)
        .then((result) => {
          if (!cancelled) setQuote(result)
        })
        .catch((caught: unknown) => {
          if (!cancelled) {
            setQuote(null)
            setQuoteError(
              caught instanceof ApiError ? caught.message : 'No se pudo cotizar el plan.',
            )
          }
        })
        .finally(() => {
          if (!cancelled) setQuoting(false)
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [body])

  const catalogByProduct = useMemo(() => {
    const map = new Map<BillingProductId, BillingPlan[]>()
    for (const entry of plans?.products ?? []) {
      map.set(entry.product, entry.plans)
    }
    return map
  }, [plans])

  const productName = useCallback(
    (id: BillingProductId) =>
      plans?.products.find((entry) => entry.product === id)?.name ??
      (id === 'crm' ? 'Kora CRM' : 'Kora E-commerce'),
    [plans],
  )

  const onSelectPlan = (product: BillingProductId, planId: string) => {
    setSelections((current) => ({ ...current, [product]: planId }))
  }

  const onSubscribe = async () => {
    if (!body || body.items.length === 0) return
    setPendingAction('subscribe')
    setError(null)
    try {
      const { initPoint } = await subscribeBilling(body)
      if (!initPoint) {
        setError('Mercado Pago no devolvió el link de pago.')
        setPendingAction(null)
        return
      }
      window.location.href = initPoint
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 403) {
        setError('Solo un administrador puede suscribirse.')
      } else {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo iniciar la suscripción.')
      }
      setPendingAction(null)
    }
  }

  const onChangePlan = async () => {
    if (!body || body.items.length === 0 || !quote) return
    const ok = await confirm({
      title: 'Cambiar plan',
      message: `El nuevo monto mensual será ${money.format(quote.total)}. El cambio aplica de inmediato.`,
      confirmLabel: 'Confirmar cambio',
    })
    if (!ok) return
    setPendingAction('change')
    setError(null)
    try {
      const next = await changeBilling(body)
      setStatus(next)
      toast.success('Plan actualizado.')
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 403) {
        setError('Solo un administrador puede cambiar el plan.')
      } else {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo cambiar el plan.')
      }
    } finally {
      setPendingAction(null)
    }
  }

  const onCancel = async () => {
    const end = status?.subscription?.currentPeriodEnd
    const until = end ? formatDate(end) : 'el fin del período'
    const ok = await confirm({
      title: 'Cancelar suscripción',
      message: `El acceso sigue hasta el ${until}. Después los productos pasan a vencidos; tus datos se conservan.`,
      confirmLabel: 'Cancelar suscripción',
      tone: 'danger',
    })
    if (!ok) return
    setPendingAction('cancel')
    setError(null)
    try {
      const next = await cancelBilling()
      setStatus(next)
      toast.success('Suscripción cancelada al final del período.')
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 403) {
        setError('Solo un administrador puede cancelar la suscripción.')
      } else {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo cancelar.')
      }
    } finally {
      setPendingAction(null)
    }
  }

  const reopenInitPoint = () => {
    const url = status?.subscription?.initPoint
    if (url) {
      window.location.href = url
    }
  }

  const enabledProducts = status?.products ?? []
  const hasCrm = enabledProducts.some((product) => product.product === 'crm')
  const hasStore = enabledProducts.some((product) => product.product === 'ecommerce')
  const hasAnyProductInTrial = enabledProducts.some((product) => product.status === 'trialing')

  return (
    <div className="card settings-section">
      <h3 className="h3">Facturación</h3>
      <p className="muted">
        Suscripciones mensuales con Mercado Pago. La prueba no pide tarjeta
        {plans ? ` (${plans.trialDays} días)` : ''}.
      </p>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      {loading || !status || !plans ? (
        <p className="muted">Cargando facturación…</p>
      ) : (
        <>
          <section className="billing-products" aria-label="Estado por producto">
            {enabledProducts.length === 0 ? (
              <p className="muted">No hay productos habilitados en esta cuenta.</p>
            ) : (
              enabledProducts.map((product) => {
                const badge = productStatusBadge(product)
                const catalogPlans = catalogByProduct.get(product.product) ?? []
                const planName =
                  catalogPlans.find((plan) => plan.id === product.plan)?.name ??
                  product.plan ??
                  (product.status === 'trialing' ? 'Prueba gratis' : 'Sin plan')
                return (
                  <article key={product.product} className="billing-product-card">
                    <div className="billing-product-head">
                      <h4>{productName(product.product)}</h4>
                      <span className={badge.className}>{badge.label}</span>
                    </div>
                    <p className="muted">
                      Plan: <strong>{planName}</strong>
                      {product.billingExempt ? ' · Bonificado' : null}
                    </p>
                  </article>
                )
              })
            )}
          </section>

          {pending ? (
            <div className="billing-pending" role="status">
              <p>
                <strong>Esperando la confirmación de Mercado Pago</strong>
              </p>
              <p className="muted">
                Cuando cargues la tarjeta, el estado se actualiza solo. Podés volver a abrir el
                checkout si lo cerraste.
              </p>
              <div className="billing-actions">
                <button
                  type="button"
                  className="btn btn-ink"
                  onClick={reopenInitPoint}
                  disabled={!status.subscription?.initPoint}
                >
                  Abrir Mercado Pago
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => void load({ quiet: true })}
                >
                  Actualizar estado
                </button>
              </div>
            </div>
          ) : null}

          {!active && accessUntil ? (
            <section className="billing-active-summary">
              <p className="billing-plan">Suscripción cancelada</p>
              <p className="muted">
                Acceso hasta el {formatDate(accessUntil)}. Después tus datos quedan guardados y
                podés suscribirte de nuevo cuando quieras.
              </p>
            </section>
          ) : null}

          {active && status.subscription ? (
            <section className="billing-active-summary">
              <p className="billing-plan">
                Suscripción activa · {money.format(status.subscription.amount)} / mes
              </p>
              {status.subscription.currentPeriodEnd ? (
                <p className="muted">
                  {status.subscription.cancelAtPeriodEnd
                    ? `Acceso hasta el ${formatDate(status.subscription.currentPeriodEnd)}.`
                    : `Próximo cobro: ${formatDate(status.subscription.currentPeriodEnd)}.`}
                </p>
              ) : null}
            </section>
          ) : null}

          {!pending && enabledProducts.length > 0 ? (
            <>
              {hasAnyProductInTrial ? (
                <p className="muted">
                  Durante la prueba tenés todo habilitado. Elegí el plan que vas a usar cuando
                  termine.
                </p>
              ) : null}
              <section className="billing-plan-picker" aria-label="Elegir planes">
                {enabledProducts.map((product) => {
                  const catalogPlans = catalogByProduct.get(product.product) ?? []
                  const selected = selections[product.product]
                  return (
                    <div key={product.product} className="billing-plan-group">
                      <h4>{productName(product.product)}</h4>
                      <div className="plan-grid">
                        {catalogPlans.map((plan) => {
                          const isCurrent = selected === plan.id
                          return (
                            <button
                              key={plan.id}
                              type="button"
                              className={isCurrent ? 'plan-card is-current' : 'plan-card'}
                              onClick={() => onSelectPlan(product.product, plan.id)}
                              aria-pressed={isCurrent}
                            >
                              <div className="plan-card-head">
                                <h4>{plan.name}</h4>
                                {isCurrent ? <span className="tag tag-sage">Seleccionado</span> : null}
                              </div>
                              <p className="price">{money.format(plan.price)}</p>
                              <p className="muted">{limitsForCatalog(plan, product.product)}</p>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}

                {hasCrm ? (
                  <label className="billing-extra-agents">
                    <span>Personas extra</span>
                    <input
                      type="number"
                      min={0}
                      max={MAX_EXTRA_AGENTS}
                      value={extraAgents}
                      onChange={(event) => {
                        const value = Number(event.target.value)
                        setExtraAgents(
                          Number.isFinite(value)
                            ? Math.max(0, Math.min(MAX_EXTRA_AGENTS, Math.trunc(value)))
                            : 0,
                        )
                      }}
                    />
                    <span className="muted">
                      {money.format(plans.extraAgentPrice)} c/u · máx. {MAX_EXTRA_AGENTS}
                    </span>
                  </label>
                ) : null}
              </section>

              <section className="billing-quote" aria-live="polite">
                {quoting && !quote ? <p className="muted">Cotizando…</p> : null}
                {quoteError ? <p className="form-error">{quoteError}</p> : null}
                {quote ? (
                  <>
                    <ul className="billing-quote-lines">
                      {quote.lines.map((line) => (
                        <li key={`${line.product}-${line.plan}`}>
                          <span>
                            {line.label ??
                              `${productName(line.product)} · ${
                                catalogByProduct
                                  .get(line.product)
                                  ?.find((plan) => plan.id === line.plan)?.name ?? line.plan
                              }`}
                          </span>
                          <span>{money.format(line.amount)}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="billing-quote-row">
                      <span>Subtotal</span>
                      <span>{money.format(quote.subtotal)}</span>
                    </p>
                    {quote.discount > 0 ? (
                      <p className="billing-quote-row billing-quote-discount">
                        <span>Combo (−{plans.comboDiscountPercent} %)</span>
                        <span>−{money.format(quote.discount)}</span>
                      </p>
                    ) : null}
                    <p className="billing-quote-total">
                      <span>Total mensual</span>
                      <strong>{money.format(quote.total)}</strong>
                    </p>
                  </>
                ) : null}
              </section>

              <div className="billing-actions">
                {!status.subscription ||
                status.subscription.status === 'cancelled' ||
                status.subscription.mpStatus === 'cancelled' ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-ink"
                      onClick={() => void onSubscribe()}
                      disabled={pendingAction !== null || !quote || (body?.items.length ?? 0) === 0}
                    >
                      {pendingAction === 'subscribe'
                        ? 'Redirigiendo…'
                        : 'Suscribirme con Mercado Pago'}
                    </button>
                    <p className="muted billing-hint">
                      La tarjeta se carga en Mercado Pago. El cobro es mensual y se puede cancelar.
                    </p>
                  </>
                ) : null}

                {active && !status.subscription?.cancelAtPeriodEnd ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-ink"
                      onClick={() => void onChangePlan()}
                      disabled={pendingAction !== null || !quote}
                    >
                      {pendingAction === 'change' ? 'Guardando…' : 'Cambiar plan'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => void onCancel()}
                      disabled={pendingAction !== null}
                    >
                      {pendingAction === 'cancel' ? 'Cancelando…' : 'Cancelar suscripción'}
                    </button>
                  </>
                ) : null}
              </div>
            </>
          ) : null}

          <section className="billing-usage" aria-label="Uso del mes">
            <h4>Uso del mes</h4>
            <UsageBar
              label="Conversaciones con IA"
              used={status.usage.aiConversationsThisMonth}
              limit={status.usage.aiConversationsLimit}
            />
            <UsageBar
              label="Personas del equipo"
              used={status.usage.agents}
              limit={status.usage.agentsLimit}
            />
            {hasStore ? (
              <UsageBar
                label="Productos de tienda"
                used={status.usage.products}
                limit={status.usage.productsLimit}
              />
            ) : null}
          </section>
        </>
      )}
    </div>
  )
}
