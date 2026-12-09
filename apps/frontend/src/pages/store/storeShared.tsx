import {
  ApiError,
  isProductInactiveError,
  type StockMovementReason,
  type StoreOrderStatus,
  type StoreProductStatus,
  type StoreShippingMethod,
} from '../../lib/api.ts'
import { ProductAccessBlocked } from '../../components/ProductAccessBlocked.tsx'

export function ProductLockedEmpty({
  title,
  eyebrow,
  status,
}: {
  title: string
  eyebrow: string
  status?: string | null
}) {
  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">{eyebrow}</p>
          <h1 className="h1">{title}</h1>
        </div>
      </div>
      <ProductAccessBlocked status={status} productName="Kora E-commerce" />
    </div>
  )
}

export function lockedStatusFromError(caught: unknown): string | null {
  if (isProductInactiveError(caught)) {
    return caught.productStatus
  }
  return null
}

export function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

export function storeErrorMessage(caught: unknown, fallback: string): string {
  if (!(caught instanceof ApiError)) {
    return fallback
  }
  switch (caught.code) {
    case 'slug_taken':
      return 'Ese slug ya está en uso.'
    case 'category_exists':
      return 'Ya existe una categoría con ese nombre.'
    case 'sku_taken':
      return 'Ese SKU ya existe.'
    case 'last_variant':
      return 'No podés borrar la única variante del producto.'
    case 'negative_stock':
      return 'El stock no puede quedar negativo.'
    case 'invalid_image':
      return 'La imagen no es válida. Usá JPEG, PNG o WebP.'
    case 'image_too_large':
      return 'La imagen supera el máximo de 3 MB.'
    case 'too_many_images':
      return 'Este producto ya tiene el máximo de 10 imágenes.'
    case 'store_not_found':
      return 'Todavía no creaste tu tienda.'
    case 'plan_limit':
      return caught.message || 'Llegaste al límite del plan.'
    default:
      return caught.message || fallback
  }
}

export function productStatusLabel(status: StoreProductStatus): string {
  if (status === 'active') return 'Activo'
  if (status === 'archived') return 'Archivado'
  return 'Borrador'
}

export function productStatusClass(status: StoreProductStatus): string {
  if (status === 'active') return 'tag tag-sage'
  return 'tag tag-neutral'
}

export function stockClass(stock: number): string {
  if (stock <= 0) return 'store-stock is-out'
  if (stock <= 3) return 'store-stock is-low'
  return 'store-stock'
}

export function movementReasonLabel(reason: StockMovementReason): string {
  switch (reason) {
    case 'initial':
      return 'Stock inicial'
    case 'manual_adjustment':
      return 'Ajuste manual'
    case 'sale':
      return 'Venta'
    case 'cancellation':
      return 'Cancelación'
    case 'external_sync':
      return 'Sincronización externa'
    default:
      return reason
  }
}

export function formatAttributes(attributes: Record<string, string>): string {
  const entries = Object.entries(attributes)
  if (entries.length === 0) {
    return '—'
  }
  return entries.map(([key, value]) => `${key}: ${value}`).join(' · ')
}

const dateTimeFormat = new Intl.DateTimeFormat('es-AR', {
  dateStyle: 'short',
  timeStyle: 'short',
})

export function formatDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) {
    return iso
  }
  return dateTimeFormat.format(date)
}

export function publicStoreUrl(slug: string): string {
  return `${window.location.origin}/t/${slug}`
}

export async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    return false
  }
}

export function orderStatusLabel(status: StoreOrderStatus): string {
  switch (status) {
    case 'pending_payment':
      return 'Pendiente de pago'
    case 'paid':
      return 'Pagado'
    case 'preparing':
      return 'Preparando'
    case 'shipped':
      return 'Enviado'
    case 'ready_for_pickup':
      return 'Listo para retirar'
    case 'delivered':
      return 'Entregado'
    case 'cancelled':
      return 'Cancelado'
    default:
      return status
  }
}

export function orderStatusClass(status: StoreOrderStatus): string {
  if (status === 'pending_payment') return 'tag tag-amber'
  if (status === 'paid') return 'tag tag-sage'
  if (status === 'preparing') return 'tag tag-mint'
  if (status === 'shipped' || status === 'ready_for_pickup') return 'tag tag-sage'
  if (status === 'delivered') return 'tag tag-mint'
  if (status === 'cancelled') return 'tag tag-red'
  return 'tag tag-neutral'
}

export function orderAdvanceActionLabel(
  status: 'preparing' | 'shipped' | 'ready_for_pickup' | 'delivered',
): string {
  switch (status) {
    case 'preparing':
      return 'Empezar a preparar'
    case 'shipped':
      return 'Marcar como enviado'
    case 'ready_for_pickup':
      return 'Listo para retirar'
    case 'delivered':
      return 'Marcar como entregado'
  }
}

export function orderFlowStatuses(
  method: StoreShippingMethod,
): Array<'paid' | 'preparing' | 'shipped' | 'ready_for_pickup' | 'delivered'> {
  return method === 'pickup'
    ? ['paid', 'preparing', 'ready_for_pickup', 'delivered']
    : ['paid', 'preparing', 'shipped', 'delivered']
}

export function isOrderNotifyEvent(
  value: string,
): value is 'paid' | 'shipped' | 'ready_for_pickup' | 'delivered' | 'cancelled' {
  return (
    value === 'paid' ||
    value === 'shipped' ||
    value === 'ready_for_pickup' ||
    value === 'delivered' ||
    value === 'cancelled'
  )
}

export function shippingMethodLabel(method: StoreShippingMethod): string {
  return method === 'pickup' ? 'Retiro' : 'Envío'
}

export function asStoreNumber(value: number | string | null | undefined): number {
  if (typeof value === 'number') return value
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export const IMAGE_ACCEPT = 'image/jpeg,image/png,image/webp'
export const IMAGE_MAX_BYTES = 3 * 1024 * 1024
export const IMAGE_MAX_PER_PRODUCT = 10

export function validateImageFile(file: File): string | null {
  const type = file.type.toLowerCase()
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
    return 'Solo se admiten JPEG, PNG o WebP.'
  }
  if (file.size > IMAGE_MAX_BYTES) {
    return 'La imagen supera el máximo de 3 MB.'
  }
  return null
}
