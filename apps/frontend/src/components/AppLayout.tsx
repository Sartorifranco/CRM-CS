import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { format, formatDistanceToNow } from 'date-fns'
import { es } from 'date-fns/locale'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.tsx'
import { InitialsAvatar } from './InitialsAvatar.tsx'
import { KoraMark } from './KoraMark.tsx'
import {
  apiFetch,
  getBillingStatus,
  getNotifications,
  getProducts,
  getStoreOrders,
  type AppNotification,
  type BillingProductId,
  type BillingStatus,
  type BillingStatusProduct,
  type NotificationType,
  type ProductItem,
  type ProductStatus,
} from '../lib/api.ts'
import { ProductAccessBlocked } from './ProductAccessBlocked.tsx'
import { ProductIntro } from './ProductIntro.tsx'
import { alertWaiting, alertsEnabled, setAlertsEnabled } from '../lib/waitingAlert.ts'

const PRODUCTS_SETTINGS_PATH = '/configuracion?tab=products'

const FALLBACK_PRODUCTS: ProductItem[] = [
  {
    id: 'crm',
    name: 'Kora CRM',
    description: '',
    available: true,
    status: 'active',
    trialEndsAt: null,
  },
]

function productSelectable(status: ProductStatus | null): boolean {
  return status === 'trialing' || status === 'active' || status === 'past_due'
}

function productHomePath(id: ProductItem['id']): string {
  if (id === 'ecommerce') {
    return '/tienda'
  }
  return '/'
}

function ProductSwitcher({ products }: { products: ProductItem[] }) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const location = useLocation()
  const currentProductId = location.pathname.startsWith('/tienda') ? 'ecommerce' : 'crm'
  const current =
    products.find((item) => item.id === currentProductId) ??
    products.find((item) => item.id === 'crm') ??
    products[0] ??
    FALLBACK_PRODUCTS[0]

  useEffect(() => {
    if (!open) {
      return
    }
    function onDocClick(event: MouseEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div className="product-switcher" ref={wrapRef}>
      <button
        type="button"
        className="product-switcher-trigger"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="product-switcher-label">{current.name}</span>
        <svg
          className={open ? 'product-switcher-chevron is-open' : 'product-switcher-chevron'}
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      {open ? (
        <div className="product-switcher-menu" role="listbox" aria-label="Productos">
          {products.map((product) => {
            const selectable = productSelectable(product.status)
            const isCurrent = product.id === currentProductId
            if (selectable && (product.id === 'crm' || product.id === 'ecommerce')) {
              return (
                <Link
                  key={product.id}
                  role="option"
                  to={productHomePath(product.id)}
                  className={isCurrent ? 'product-switcher-item is-current' : 'product-switcher-item'}
                  onClick={() => setOpen(false)}
                >
                  {product.name}
                </Link>
              )
            }
            if (selectable) {
              return (
                <Link
                  key={product.id}
                  role="option"
                  to={PRODUCTS_SETTINGS_PATH}
                  className={isCurrent ? 'product-switcher-item is-current' : 'product-switcher-item'}
                  onClick={() => setOpen(false)}
                >
                  {product.name}
                </Link>
              )
            }
            // Sin contratar: la tienda abre su presentación (AppLayout muestra ProductIntro en /tienda).
            if (product.available && product.status === null) {
              return (
                <Link
                  key={product.id}
                  role="option"
                  to={product.id === 'ecommerce' ? productHomePath(product.id) : PRODUCTS_SETTINGS_PATH}
                  className="product-switcher-item is-muted"
                  onClick={() => setOpen(false)}
                >
                  <span>{product.name}</span>
                  <span className="product-switcher-hint">Probar 14 días</span>
                </Link>
              )
            }
            if (product.available) {
              // Vencido, suspendido o cancelado: se resuelve en Facturación / Productos.
              return (
                <Link
                  key={product.id}
                  role="option"
                  to={PRODUCTS_SETTINGS_PATH}
                  className="product-switcher-item is-muted"
                  onClick={() => setOpen(false)}
                >
                  <span>{product.name}</span>
                  <span className="product-switcher-hint">Inactivo</span>
                </Link>
              )
            }
            return (
              <div key={product.id} role="option" aria-disabled="true" className="product-switcher-item is-muted">
                <span>{product.name}</span>
                <span className="product-switcher-hint">Próximamente</span>
              </div>
            )
          })}
          <Link
            to={PRODUCTS_SETTINGS_PATH}
            className="product-switcher-item product-switcher-manage"
            onClick={() => setOpen(false)}
          >
            Administrar productos
          </Link>
        </div>
      ) : null}
    </div>
  )
}

type NavIconName =
  | 'home'
  | 'inbox'
  | 'pipeline'
  | 'quotes'
  | 'tasks'
  | 'appointments'
  | 'campaigns'
  | 'activity'
  | 'settings'
  | 'contacts'
  | 'storeHome'
  | 'storeOrders'
  | 'storeProducts'
  | 'storeCategories'
  | 'storeInventory'
  | 'storeSettings'

interface NavItem {
  to: string
  label: string
  end: boolean
  icon: NavIconName
}

const PLATFORM_NAV: NavItem[] = [
  { to: '/actividad', label: 'Actividad', end: false, icon: 'activity' },
  { to: '/configuracion', label: 'Configuración', end: false, icon: 'settings' },
]

const CRM_NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Operación diaria',
    items: [
      { to: '/', label: 'Inicio', end: true, icon: 'home' },
      { to: '/bandeja', label: 'Conversaciones', end: false, icon: 'inbox' },
      { to: '/contactos', label: 'Contactos', end: false, icon: 'contacts' },
      { to: '/pipeline', label: 'Ventas', end: false, icon: 'pipeline' },
      { to: '/presupuestos', label: 'Presupuestos', end: false, icon: 'quotes' },
      { to: '/turnos', label: 'Turnos', end: false, icon: 'appointments' },
      { to: '/tareas', label: 'Tareas', end: false, icon: 'tasks' },
      { to: '/campanas', label: 'Campañas', end: false, icon: 'campaigns' },
    ],
  },
  {
    label: 'Plataforma',
    items: PLATFORM_NAV,
  },
]

const STORE_NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Tienda',
    items: [
      { to: '/tienda', label: 'Resumen', end: true, icon: 'storeHome' },
      { to: '/tienda/pedidos', label: 'Pedidos', end: false, icon: 'storeOrders' },
      { to: '/tienda/productos', label: 'Productos', end: false, icon: 'storeProducts' },
      { to: '/tienda/categorias', label: 'Categorías', end: false, icon: 'storeCategories' },
      { to: '/tienda/inventario', label: 'Inventario', end: false, icon: 'storeInventory' },
      { to: '/tienda/configuracion', label: 'Ajustes de la tienda', end: false, icon: 'storeSettings' },
    ],
  },
  {
    label: 'Plataforma',
    items: PLATFORM_NAV,
  },
]

const ATTENTION_REFRESH_MS = 10_000
const NOTIFICATIONS_REFRESH_MS = 60_000
const DAY_MS = 24 * 60 * 60 * 1000

function notificationsStorageKey(userId: string): string {
  return `kora.notifications.readAt.${userId}`
}

function notificationIcon(type: NotificationType): string {
  switch (type) {
    case 'escalated':
      return '!'
    case 'assigned':
      return '→'
    case 'task_due':
      return '✓'
    case 'appointment':
      return '◷'
    case 'pending_ai':
      return '✦'
    case 'quote_accepted':
      return '$'
  }
}

const iconProps = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
  focusable: false as const,
}

function NavIcon({ name }: { name: NavIconName }) {
  switch (name) {
    case 'home':
      return (
        <svg {...iconProps}>
          <path d="M4 11l8-6 8 6v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z" />
        </svg>
      )
    case 'inbox':
      return (
        <svg {...iconProps}>
          <path d="M4 13h4.2l1.6 2h4.4l1.6-2H20" />
          <path d="M5 5.5h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1z" />
        </svg>
      )
    case 'pipeline':
      return (
        <svg {...iconProps}>
          <path d="M4 5h16l-6.2 7.2V19L10.5 20.2v-8L4 5z" />
        </svg>
      )
    case 'quotes':
      return (
        <svg {...iconProps}>
          <path d="M7 3.5h7.5L18 7v13.5H7z" />
          <path d="M14.5 3.5V7H18" />
          <path d="M10 11h5M10 14.5h5M10 18h3" />
        </svg>
      )
    case 'tasks':
      return (
        <svg {...iconProps}>
          <path d="M9 6h11M9 12h11M9 18h11" />
          <path d="M4.5 6.2l1.2 1.2 2.1-2.2M4.5 12.2l1.2 1.2 2.1-2.2M4.5 18.2l1.2 1.2 2.1-2.2" />
        </svg>
      )
    case 'appointments':
      return (
        <svg {...iconProps}>
          <rect x="4" y="5" width="16" height="15" rx="2" />
          <path d="M4 9h16M9 3v4M15 3v4" />
        </svg>
      )
    case 'campaigns':
      return (
        <svg {...iconProps}>
          <path d="M5 10.2v3.6h2.8L14 18V6L7.8 10.2H5z" />
          <path d="M17 9.2a3.8 3.8 0 0 1 0 5.6" />
        </svg>
      )
    case 'activity':
      return (
        <svg {...iconProps}>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 8v4.5l2.8 1.8" />
        </svg>
      )
    case 'settings':
      return (
        <svg {...iconProps}>
          <circle cx="12" cy="12" r="3" />
          <path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6.1 6.1l1.5 1.5M16.4 16.4l1.5 1.5M17.9 6.1l-1.5 1.5M7.6 16.4l-1.5 1.5" />
        </svg>
      )
    case 'contacts':
      return (
        <svg {...iconProps}>
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
      )
    case 'storeHome':
      return (
        <svg {...iconProps}>
          <path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1z" />
        </svg>
      )
    case 'storeOrders':
      return (
        <svg {...iconProps}>
          <path d="M7 7h10v12H7z" />
          <path d="M9 7V5.8A1.8 1.8 0 0 1 10.8 4h2.4A1.8 1.8 0 0 1 15 5.8V7M9 11h6M9 15h4" />
        </svg>
      )
    case 'storeProducts':
      return (
        <svg {...iconProps}>
          <path d="M5 7.5h14l-1.2 12.2a1 1 0 0 1-1 .9H7.2a1 1 0 0 1-1-.9L5 7.5z" />
          <path d="M9 7.5V6a3 3 0 0 1 6 0v1.5" />
        </svg>
      )
    case 'storeCategories':
      return (
        <svg {...iconProps}>
          <path d="M4 7h7v7H4zM13 7h7v3h-7zM13 13h7v4h-7zM4 17h7v3H4z" />
        </svg>
      )
    case 'storeInventory':
      return (
        <svg {...iconProps}>
          <path d="M4 7.5h16v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
          <path d="M8 7.5V6a4 4 0 0 1 8 0v1.5M9 12h6M9 16h4" />
        </svg>
      )
    case 'storeSettings':
      return (
        <svg {...iconProps}>
          <path d="M4 8.5 12 4l8 4.5v3.2c0 4.4-3.2 8.4-8 9.3-4.8-.9-8-4.9-8-9.3z" />
          <circle cx="12" cy="12" r="2.2" />
        </svg>
      )
  }
}

function MenuIcon({ open }: { open: boolean }) {
  return open ? (
    <svg {...iconProps}>
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  ) : (
    <svg {...iconProps}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </svg>
  )
}

interface TeamMember {
  id: string
  name: string
  email: string
  role: 'admin' | 'agent'
}

const ROLE_LABEL: Record<TeamMember['role'], string> = {
  admin: 'Administrador',
  agent: 'Integrante',
}

const PRODUCT_LABEL: Record<BillingProductId, string> = {
  crm: 'Kora CRM',
  ecommerce: 'Kora E-commerce',
}

function shortDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : format(date, "d 'de' MMMM", { locale: es })
}

function daysUntil(iso: string | null | undefined): number | null {
  if (!iso) return null
  const ends = new Date(iso).getTime()
  if (!Number.isFinite(ends)) return null
  return Math.ceil((ends - Date.now()) / DAY_MS)
}

function daysPhrase(days: number): string {
  if (days <= 0) return 'hoy'
  if (days === 1) return '1 día'
  return `${days} días`
}

function agentsUsageLabel(status: BillingStatus): string {
  const limit = status.usage.agentsLimit
  const numAgents = status.usage.agents
  if (limit === null) {
    return `${numAgents} ${numAgents === 1 ? 'persona' : 'personas'}`
  }
  return `${numAgents} de ${limit} personas`
}

function agentsUsageRatio(status: BillingStatus): number | null {
  const limit = status.usage.agentsLimit
  if (limit === null || limit <= 0) return null
  return Math.min(1, status.usage.agents / limit)
}

interface PlanSummary {
  eyebrow: string
  text: ReactNode
  usage: number | null
}

function planSummary(status: BillingStatus): PlanSummary {
  const agents = agentsUsageLabel(status)
  const usage = agentsUsageRatio(status)
  const pastDue = status.products.find((product) => product.status === 'past_due')
  if (pastDue) {
    const left = daysUntil(pastDue.graceEndsAt)
    return {
      eyebrow: 'Pago pendiente',
      text: (
        <>
          <b>Actualizá el medio de pago</b>
          {left !== null ? ` · gracia ${daysPhrase(left)}` : null}
        </>
      ),
      usage,
    }
  }

  const trials = status.products
    .filter((product) => product.status === 'trialing' && !product.billingExempt)
    .map((product) => ({ product, days: daysUntil(product.trialEndsAt) }))
    .filter((entry): entry is { product: BillingStatusProduct; days: number } => entry.days !== null)
    .sort((a, b) => a.days - b.days)

  if (trials.length > 0) {
    const soonest = trials[0]
    if (soonest.days >= 0) {
      return {
        eyebrow: 'Prueba gratis',
        text: (
          <>
            Te quedan <b>{daysPhrase(soonest.days)}</b> · {agents}
          </>
        ),
        usage,
      }
    }
  }

  const blocked = status.products.find(
    (product) => product.status === 'expired' || product.status === 'suspended',
  )
  if (blocked) {
    return {
      eyebrow: blocked.status === 'suspended' ? 'Suspendido' : 'Prueba vencida',
      text: (
        <>
          <b>Elegí un plan</b> para seguir usando Kora.
        </>
      ),
      usage: null,
    }
  }

  const sub = status.subscription
  if (sub && (sub.status === 'active' || sub.mpStatus === 'authorized')) {
    let detail: ReactNode = 'Activo'
    if (sub.currentPeriodEnd) {
      detail = sub.cancelAtPeriodEnd ? (
        <>
          Se cancela el <b>{shortDate(sub.currentPeriodEnd)}</b>
        </>
      ) : (
        <>
          Activo · renueva el <b>{shortDate(sub.currentPeriodEnd)}</b>
        </>
      )
    }
    return {
      eyebrow: 'Suscripción',
      text: (
        <>
          {detail} · {agents}
        </>
      ),
      usage,
    }
  }

  return {
    eyebrow: 'Facturación',
    text: (
      <>
        {agents}
      </>
    ),
    usage,
  }
}

function isSettingsPath(pathname: string): boolean {
  return pathname.startsWith('/configuracion') || pathname.startsWith('/settings')
}

function inactiveProductForPath(
  status: BillingStatus,
  pathname: string,
): BillingStatusProduct | null {
  if (isSettingsPath(pathname)) {
    return null
  }
  const productId: BillingProductId = pathname.startsWith('/tienda') ? 'ecommerce' : 'crm'
  const product = status.products.find((entry) => entry.product === productId)
  if (!product) return null
  if (product.status === 'expired' || product.status === 'suspended') {
    return product
  }
  return null
}

interface BillingBanner {
  tone: 'warning' | 'danger'
  text: ReactNode
}

function billingBanner(status: BillingStatus): BillingBanner | null {
  const pastDue = status.products.find((product) => product.status === 'past_due')
  if (pastDue) {
    const left = daysUntil(pastDue.graceEndsAt)
    const grace =
      left === null
        ? 'Actualizá el medio de pago en Mercado Pago'
        : `Tenés ${daysPhrase(left)} para actualizar el medio de pago en Mercado Pago`
    return {
      tone: 'danger',
      text: (
        <>
          No pudimos cobrar tu suscripción. {grace}.{' '}
          <Link to="/configuracion?tab=billing">Ir a Facturación</Link>
        </>
      ),
    }
  }

  const endingSoon = status.products
    .filter((product) => product.status === 'trialing' && !product.billingExempt)
    .map((product) => ({ product, days: daysUntil(product.trialEndsAt) }))
    .filter(
      (entry): entry is { product: BillingStatusProduct; days: number } =>
        entry.days !== null && entry.days <= 3 && entry.days >= 0,
    )
    .sort((a, b) => a.days - b.days)

  if (endingSoon.length > 0) {
    const { product, days } = endingSoon[0]
    return {
      tone: 'warning',
      text: (
        <>
          Tu prueba de {PRODUCT_LABEL[product.product]} termina en {daysPhrase(days)}.{' '}
          <Link to="/configuracion?tab=billing">Ir a Facturación</Link>
        </>
      ),
    }
  }

  return null
}

function sectionFor(pathname: string): string {
  if (pathname === '/') {
    return '/'
  }
  if (pathname.startsWith('/tienda')) {
    if (pathname.startsWith('/tienda/pedidos')) {
      return '/tienda/pedidos'
    }
    if (pathname.startsWith('/tienda/productos')) {
      return '/tienda/productos'
    }
    if (pathname.startsWith('/tienda/categorias')) {
      return '/tienda/categorias'
    }
    if (pathname.startsWith('/tienda/inventario')) {
      return '/tienda/inventario'
    }
    if (pathname.startsWith('/tienda/configuracion')) {
      return '/tienda/configuracion'
    }
    return '/tienda'
  }
  const first = `/${pathname.split('/')[1] ?? ''}`
  return first === '/settings' ? '/configuracion' : first
}

function pageLabel(section: string, inStore: boolean): string {
  const groups = inStore ? STORE_NAV_GROUPS : CRM_NAV_GROUPS
  for (const group of groups) {
    const item = group.items.find((entry) => entry.to === section)
    if (item) {
      return item.label
    }
  }
  if (section === '/tienda/productos') {
    return 'Productos'
  }
  return inStore ? 'Resumen' : 'Inicio'
}

export function AppLayout() {
  const { tenantId, userId, logout } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const [billing, setBilling] = useState<BillingStatus | null>(null)
  const [products, setProducts] = useState<ProductItem[]>(FALLBACK_PRODUCTS)
  const [productsLoaded, setProductsLoaded] = useState(false)
  const [productsVersion, setProductsVersion] = useState(0)
  const [navOpen, setNavOpen] = useState(false)
  const [currentUser, setCurrentUser] = useState<TeamMember | null>(null)
  const [attentionCount, setAttentionCount] = useState(0)
  const [alertsOn, setAlertsOn] = useState(alertsEnabled)
  const [paidOrdersCount, setPaidOrdersCount] = useState(0)
  const [notifications, setNotifications] = useState<AppNotification[]>([])
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [notificationsReadAt, setNotificationsReadAt] = useState<string | null>(null)
  const [panelHighlightBefore, setPanelHighlightBefore] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const notificationsRef = useRef<HTMLDivElement>(null)
  const inStore = location.pathname.startsWith('/tienda')
  const navGroups = inStore ? STORE_NAV_GROUPS : CRM_NAV_GROUPS
  const section = sectionFor(location.pathname)
  const onBillingPage = section === '/configuracion'
  const banner = billing && !onBillingPage ? billingBanner(billing) : null
  const plan = billing ? planSummary(billing) : null
  const blockedProduct = billing ? inactiveProductForPath(billing, location.pathname) : null
  // Tienda nunca contratada (sin TenantProduct): presentación + prueba en vez de las pantallas
  // internas, que solo devolverían 402. Vencida/suspendida la resuelve blockedProduct.
  const ecommerceProduct = products.find((item) => item.id === 'ecommerce')
  const storeWaiting = inStore && !productsLoaded
  const storeIntro = inStore && productsLoaded && ecommerceProduct?.status === null
  const storeUsable = inStore && productsLoaded && productSelectable(ecommerceProduct?.status ?? null)

  useEffect(() => {
    setNavOpen(false)
  }, [location.pathname])

  useEffect(() => {
    if (!storeUsable) {
      setPaidOrdersCount(0)
      return
    }
    let cancelled = false
    getStoreOrders({ status: 'paid', limit: 100 })
      .then((orders) => {
        if (!cancelled) setPaidOrdersCount(orders.length)
      })
      .catch(() => {
        if (!cancelled) setPaidOrdersCount(0)
      })
    return () => {
      cancelled = true
    }
  }, [storeUsable, location.pathname])

  useEffect(() => {
    if (!userId) {
      setCurrentUser(null)
      return
    }
    let cancelled = false
    apiFetch<TeamMember[]>('/team')
      .then((members) => {
        if (!cancelled) {
          setCurrentUser(members.find((member) => member.id === userId) ?? null)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCurrentUser(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [userId])

  useEffect(() => {
    let cancelled = false
    getBillingStatus()
      .then((status) => {
        if (!cancelled) {
          setBilling(status)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBilling(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [location.pathname, location.search, productsVersion])

  useEffect(() => {
    let cancelled = false
    getProducts()
      .then((list) => {
        if (!cancelled && list.length > 0) {
          setProducts(list)
        }
      })
      .catch(() => {
        // Si falla, se conserva el fallback de Kora CRM.
      })
      .finally(() => {
        if (!cancelled) setProductsLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [productsVersion])

  useEffect(() => {
    let cancelled = false
    let waiting: Set<string> | null = null
    const load = () => {
      apiFetch<{ id: string }[]>('/conversations?status=needs_human')
        .then((conversations) => {
          if (cancelled) {
            return
          }
          setAttentionCount(conversations.length)
          const ids = new Set(conversations.map((conversation) => conversation.id))
          // La primera carga no avisa: solo lo que aparece mientras Kora está abierto.
          const isNew = waiting !== null && [...ids].some((id) => !waiting?.has(id))
          waiting = ids
          if (isNew) {
            alertWaiting(ids.size)
          }
        })
        .catch(() => {
          // El contador es informativo: si falla, se conserva el último valor.
        })
    }
    load()
    const timer = window.setInterval(load, ATTENTION_REFRESH_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (!userId) {
      setNotifications([])
      setNotificationsReadAt(null)
      return
    }
    const stored = window.localStorage.getItem(notificationsStorageKey(userId))
    setNotificationsReadAt(stored)
    let cancelled = false
    const load = () => {
      getNotifications()
        .then((items) => {
          if (!cancelled) {
            setNotifications(items)
          }
        })
        .catch(() => {
          // Panel informativo: se conserva la última lista.
        })
    }
    load()
    const timer = window.setInterval(load, NOTIFICATIONS_REFRESH_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [userId])

  useEffect(() => {
    if (!notificationsOpen) {
      return
    }
    function onDocClick(event: MouseEvent) {
      if (!notificationsRef.current?.contains(event.target as Node)) {
        setNotificationsOpen(false)
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setNotificationsOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [notificationsOpen])

  const unreadNotifications = useMemo(() => {
    if (!notificationsReadAt) {
      return notifications
    }
    const readAt = new Date(notificationsReadAt).getTime()
    if (Number.isNaN(readAt)) {
      return notifications
    }
    return notifications.filter((item) => new Date(item.at).getTime() > readAt)
  }, [notifications, notificationsReadAt])

  function markNotificationsRead(options?: { clearHighlight?: boolean }) {
    if (!userId) {
      return
    }
    const stamp = new Date().toISOString()
    window.localStorage.setItem(notificationsStorageKey(userId), stamp)
    setNotificationsReadAt(stamp)
    if (options?.clearHighlight) {
      setPanelHighlightBefore(stamp)
    }
  }

  function openNotificationsPanel() {
    setNotificationsOpen((open) => {
      const next = !open
      if (next) {
        setPanelHighlightBefore(notificationsReadAt)
        markNotificationsRead()
      }
      return next
    })
  }

  function onSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const term = query.trim()
    navigate(term ? `/bandeja?q=${encodeURIComponent(term)}` : '/bandeja')
  }

  const displayName = currentUser?.name || tenantId || 'Cuenta'
  const unreadCount = unreadNotifications.length

  useEffect(() => {
    document.title = attentionCount > 0 ? `(${attentionCount}) Kora` : 'Kora'
  }, [attentionCount])

  return (
    <div className="shell">
      <aside className={navOpen ? 'side is-open' : 'side'}>
        <div className="side-top">
          <Link to="/" className="brand" aria-label="Kora, ir al inicio">
            <KoraMark size={30} />
            <span className="brand-word">kora</span>
          </Link>
          <button
            type="button"
            className="nav-toggle"
            aria-expanded={navOpen}
            aria-controls="side-menu"
            onClick={() => setNavOpen((open) => !open)}
          >
            <MenuIcon open={navOpen} />
            <span className="sr-only">{navOpen ? 'Cerrar menú' : 'Abrir menú'}</span>
          </button>
        </div>
        <div id="side-menu" className="side-menu">
          <ProductSwitcher products={products} />
          {navGroups.map((group) => (
            <nav key={group.label} className="nav" aria-label={group.label}>
              <div className="eyebrow nav-label">{group.label}</div>
              {group.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  className={({ isActive }) => (isActive ? 'active' : undefined)}
                >
                  <NavIcon name={item.icon} />
                  {item.label}
                  {item.to === '/bandeja' && attentionCount > 0 ? (
                    <span className="count" aria-label={`${attentionCount} necesitan atención`}>
                      {attentionCount}
                    </span>
                  ) : null}
                  {item.to === '/tienda/pedidos' && paidOrdersCount > 0 ? (
                    <span className="count" aria-label={`${paidOrdersCount} pedidos pagados`}>
                      {paidOrdersCount}
                    </span>
                  ) : null}
                </NavLink>
              ))}
            </nav>
          ))}
          <div className="side-foot">
            {plan ? (
              <Link to="/configuracion?tab=billing" className="plan-card">
                <div className="eyebrow">{plan.eyebrow}</div>
                <p>{plan.text}</p>
                {plan.usage !== null ? (
                  <div className="bar" aria-hidden="true">
                    <span style={{ width: `${Math.round(plan.usage * 100)}%` }} />
                  </div>
                ) : null}
              </Link>
            ) : null}
            <div className="me">
              <InitialsAvatar name={displayName} seed={currentUser?.id || tenantId || 'cuenta'} />
              <div className="me-text">
                <div className="me-name">{displayName}</div>
                <div className="me-role">
                  {currentUser ? ROLE_LABEL[currentUser.role] : 'Espacio de trabajo'}
                </div>
              </div>
              <button type="button" className="me-logout" onClick={logout} title="Cerrar sesión">
                <svg {...iconProps}>
                  <path d="M10 7V6a1 1 0 0 0-1-1H6a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1" />
                  <path d="M13.5 16.5 18 12l-4.5-4.5M18 12H9" />
                </svg>
                <span className="sr-only">Cerrar sesión</span>
              </button>
            </div>
          </div>
        </div>
      </aside>
      <main className="main">
        <div className="topbar">
          <div className="crumbs">
            Kora / <b>{pageLabel(section, inStore)}</b>
          </div>
          <div className="top-actions">
            <form className="control top-search" role="search" onSubmit={onSearch}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-3.5-3.5" />
              </svg>
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Buscar conversaciones…"
                aria-label="Buscar en conversaciones"
              />
            </form>
            <div className="notif-wrap" ref={notificationsRef}>
              <button
                type="button"
                className="icon-btn"
                aria-expanded={notificationsOpen}
                aria-haspopup="true"
                title={
                  unreadCount > 0
                    ? `${unreadCount} notificaciones nuevas`
                    : 'Notificaciones'
                }
                onClick={openNotificationsPanel}
              >
                {unreadCount > 0 ? <span className="dot" /> : null}
                {unreadCount > 0 ? (
                  <span className="notif-count" aria-hidden="true">
                    {unreadCount > 9 ? '9+' : unreadCount}
                  </span>
                ) : null}
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                  <path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z" />
                  <path d="M10 20a2 2 0 0 0 4 0" />
                </svg>
                <span className="sr-only">Notificaciones</span>
              </button>
              {notificationsOpen ? (
                <div className="notif-panel" role="dialog" aria-label="Notificaciones">
                  <label className="notif-alerts">
                    <input
                      type="checkbox"
                      checked={alertsOn}
                      onChange={(event) => {
                        setAlertsOn(event.target.checked)
                        void setAlertsEnabled(event.target.checked)
                      }}
                    />
                    Avisarme con sonido cuando alguien espera
                  </label>
                  <header className="notif-panel-h">
                    <strong>Notificaciones</strong>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => markNotificationsRead({ clearHighlight: true })}
                    >
                      Marcar todo como leído
                    </button>
                  </header>
                  {notifications.length === 0 ? (
                    <p className="muted notif-empty">No hay novedades por ahora.</p>
                  ) : (
                    <ul className="notif-list">
                      {notifications.map((item) => {
                        const isNew =
                          !panelHighlightBefore ||
                          new Date(item.at).getTime() > new Date(panelHighlightBefore).getTime()
                        return (
                          <li key={item.id}>
                            <Link
                              to={item.link}
                              className={isNew ? 'notif-item is-new' : 'notif-item'}
                              onClick={() => setNotificationsOpen(false)}
                            >
                              <span className="notif-ico" aria-hidden="true">
                                {notificationIcon(item.type)}
                              </span>
                              <span className="notif-body">
                                <strong>{item.title}</strong>
                                <span className="muted">{item.detail}</span>
                                <time dateTime={item.at}>
                                  {formatDistanceToNow(new Date(item.at), {
                                    addSuffix: true,
                                    locale: es,
                                  })}
                                </time>
                              </span>
                            </Link>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>
        {banner ? (
          <div
            className={
              banner.tone === 'danger' ? 'billing-banner billing-banner--danger' : 'billing-banner'
            }
            role="status"
          >
            {banner.text}
          </div>
        ) : null}
        {storeWaiting ? null : storeIntro && ecommerceProduct ? (
          <div className="page-enter">
            <ProductIntro
              productId="ecommerce"
              available={ecommerceProduct.available}
              onStarted={() => setProductsVersion((value) => value + 1)}
            />
          </div>
        ) : blockedProduct ? (
          <div className="page-enter">
            <ProductAccessBlocked
              status={blockedProduct.status}
              productName={PRODUCT_LABEL[blockedProduct.product]}
            />
          </div>
        ) : (
          <Outlet />
        )}
      </main>
    </div>
  )
}
