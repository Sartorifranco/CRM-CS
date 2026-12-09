import { Link } from 'react-router-dom'
import type { BillingProductStatus } from '../lib/api.ts'

const BILLING_PATH = '/configuracion?tab=billing'
const PRODUCTS_PATH = '/configuracion?tab=products'

export function productBlockCopy(status: BillingProductStatus | string | null | undefined): {
  title: string
  detail: string
  ctaLabel: string
  ctaTo: string
} {
  if (status === 'expired') {
    return {
      title: 'Tu prueba terminó',
      detail: 'Tus datos están guardados. Elegí un plan para seguir usando este producto.',
      ctaLabel: 'Ir a Facturación',
      ctaTo: BILLING_PATH,
    }
  }
  if (status === 'suspended') {
    return {
      title: 'Suscripción suspendida',
      detail: 'Tus datos están guardados. Actualizá el medio de pago para reactivar el acceso.',
      ctaLabel: 'Ir a Facturación',
      ctaTo: BILLING_PATH,
    }
  }
  return {
    title: 'Producto no disponible',
    detail: 'Tu empresa no tiene este producto activo.',
    ctaLabel: 'Ver productos',
    ctaTo: PRODUCTS_PATH,
  }
}

export function ProductAccessBlocked({
  status,
  productName,
}: {
  status?: BillingProductStatus | string | null
  productName?: string
}) {
  const copy = productBlockCopy(status)
  return (
    <div className="product-locked" role="status">
      <p>
        <strong>{copy.title}</strong>
        {productName ? ` · ${productName}` : null}
      </p>
      <p className="muted">{copy.detail}</p>
      <Link className="btn btn-ink" to={copy.ctaTo}>
        {copy.ctaLabel}
      </Link>
    </div>
  )
}
