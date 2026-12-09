import { useEffect, useState } from 'react'
import {
  ApiError,
  getBillingPlans,
  startProductTrial,
  type BillingPlan,
  type BillingPlansResponse,
  type ProductId,
} from '../lib/api.ts'

interface ProductIntroProps {
  productId: ProductId
  available: boolean
  onStarted: () => void
}

interface ProductDetails {
  name: string
  description: string
  includes: string[]
}

const productDetails: Record<ProductId, ProductDetails> = {
  crm: {
    name: 'Kora CRM',
    description: 'Todas las conversaciones de tus clientes en un lugar, con un asistente que responde y deriva a tu equipo.',
    includes: [
      'WhatsApp, email y chat web en una sola bandeja',
      'Asistente que responde y deriva a tu equipo',
      'Ventas, tareas, turnos y campañas',
    ],
  },
  ecommerce: {
    name: 'Kora E-commerce',
    description: 'Tu tienda online conectada con tus conversaciones: tus clientes compran y pagan con tu Mercado Pago.',
    includes: [
      'Catálogo con variantes, fotos y categorías',
      'Tienda pública con tu propio link',
      'Cobro con tu cuenta de Mercado Pago',
      'Pedidos, entregas y seguimiento para el comprador',
      'Stock que se descuenta solo al vender',
      'Avisos al comprador por email y WhatsApp',
    ],
  },
  tickets: {
    name: 'Kora Tickets',
    description: 'Mesa de ayuda para ordenar los pedidos de soporte de tus clientes.',
    includes: [
      'Tickets con prioridad y responsable',
      'Tiempos de respuesta',
      'Historial por cliente',
    ],
  },
}

const currencyFormatter = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  maximumFractionDigits: 0,
})

export function ProductIntro({ productId, available, onStarted }: ProductIntroProps) {
  const [loadingPrices, setLoadingPrices] = useState(false)
  const [billingPlans, setBillingPlans] = useState<BillingPlansResponse | null>(null)
  const [loadingTrial, setLoadingTrial] = useState(false)
  const [trialError, setTrialError] = useState<string | null>(null)

  const product = productDetails[productId]

  useEffect(() => {
    if (!available) {
      return
    }

    const fetchBillingPlans = async () => {
      setLoadingPrices(true)
      try {
        const data = await getBillingPlans()
        setBillingPlans(data)
      } catch (error) {
        console.error('Error fetching billing plans:', error)
        // No mostramos la tarjeta de precios si falla la carga.
      } finally {
        setLoadingPrices(false)
      }
    }

    void fetchBillingPlans()
  }, [available])

  const handleStartTrial = async () => {
    setLoadingTrial(true)
    setTrialError(null)
    try {
      await startProductTrial(productId)
      onStarted()
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        if (err.code === 'forbidden') {
          setTrialError('Solo un administrador de la empresa puede activar la prueba.')
        } else if (err.code === 'product_already_enabled') {
          onStarted() // Ya estaba activo, lo consideramos un éxito.
        } else {
          setTrialError('No se pudo activar la prueba. Probá de nuevo en un rato.')
        }
      } else {
        setTrialError('Ocurrió un error inesperado al activar la prueba.')
      }
    } finally {
      setLoadingTrial(false)
    }
  }

  const productBillingPlans = billingPlans?.products.find(p => p.product === productId)
  const trialDays = billingPlans?.trialDays || 14

  return (
    <div style={{ maxWidth: 720, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div className="page-head">
        <p className="eyebrow">Servicios de Kora</p>
        <h1 className="h1">{product.name}</h1>
        <p className="muted">{product.description}</p>
      </div>

      <div className="card">
        <h2 className="h2">Qué incluye</h2>
        <ul>
          {product.includes.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      </div>

      {available ? (
        <>
          {loadingPrices && <div className="card">Cargando precios…</div>}
          {!loadingPrices && productBillingPlans && (
            <div className="card">
              <h2 className="h2">Precios</h2>
              <ul>
                {productBillingPlans.plans.map((plan: BillingPlan) => (
                  <li key={plan.id}>
                    {plan.name}: {currencyFormatter.format(plan.price)}/mes
                  </li>
                ))}
              </ul>
              {billingPlans?.comboDiscountPercent !== undefined &&
                billingPlans.comboDiscountPercent > 0 && (
                  <p className="muted">
                    Si contratás más de un servicio, tenés {billingPlans.comboDiscountPercent} % de
                    descuento en el total.
                  </p>
                )}
            </div>
          )}

          <div className="card">
            <button
              type="button"
              className="btn btn-ink"
              onClick={handleStartTrial}
              disabled={loadingTrial}
            >
              {loadingTrial ? 'Activando…' : `Empezar prueba de ${trialDays} días`}
            </button>
            <p className="muted">Sin tarjeta. Al terminar elegís si seguís.</p>
            {trialError && <p className="form-error">{trialError}</p>}
          </div>
        </>
      ) : (
        <div className="card">
          <h2 className="h2">Próximamente</h2>
          <p className="muted">Estamos terminando este servicio. Te vamos a avisar cuando esté listo.</p>
        </div>
      )}
    </div>
  )
}
