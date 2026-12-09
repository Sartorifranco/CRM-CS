import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ListSkeleton } from '../../components/Skeleton.tsx'
import { useToast } from '../../context/ToastContext.tsx'
import {
  ApiError,
  getChannels,
  getPaymentIntegration,
  getStore,
  isProductNotEnabledError,
  saveStore,
  type Store,
} from '../../lib/api.ts'
import {
  asStoreNumber,
  copyText,
  ProductLockedEmpty,
  publicStoreUrl,
  slugify,
  storeErrorMessage,
} from './storeShared.tsx'

export function StoreSettingsPage() {
  const toast = useToast()
  const [store, setStore] = useState<Store | null>(null)
  const [loading, setLoading] = useState(true)
  const [productLocked, setProductLocked] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [needsCreate, setNeedsCreate] = useState(false)
  const [mpConfigured, setMpConfigured] = useState<boolean | null>(null)
  const [hasEmailChannel, setHasEmailChannel] = useState(false)
  const [whatsappConnected, setWhatsappConnected] = useState(false)

  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [currency, setCurrency] = useState('ARS')
  const [contactEmail, setContactEmail] = useState('')
  const [contactPhone, setContactPhone] = useState('')
  const [pickupEnabled, setPickupEnabled] = useState(true)
  const [pickupAddress, setPickupAddress] = useState('')
  const [shippingEnabled, setShippingEnabled] = useState(false)
  const [shippingCost, setShippingCost] = useState('0')
  const [notifyEmail, setNotifyEmail] = useState(true)
  const [notifyWhatsApp, setNotifyWhatsApp] = useState(false)
  const [saving, setSaving] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  function applyStore(data: Store) {
    setStore(data)
    setName(data.name)
    setSlug(data.slug)
    setCurrency(data.currency || 'ARS')
    setContactEmail(data.contactEmail ?? '')
    setContactPhone(data.contactPhone ?? '')
    setPickupEnabled(data.pickupEnabled ?? true)
    setPickupAddress(data.pickupAddress ?? '')
    setShippingEnabled(data.shippingEnabled ?? false)
    setShippingCost(String(asStoreNumber(data.shippingCost)))
    setNotifyEmail(data.notifyEmail ?? true)
    setNotifyWhatsApp(data.notifyWhatsApp ?? false)
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    Promise.all([
      getStore(),
      getPaymentIntegration().catch(() => null),
      getChannels().catch(() => []),
    ])
      .then(([data, payment, channels]) => {
        if (cancelled) return
        applyStore(data)
        setNeedsCreate(false)
        setLoadError(null)
        setMpConfigured(payment?.configured ?? false)
        setHasEmailChannel(channels.some((channel) => channel.type === 'email'))
        setWhatsappConnected(
          channels.some((channel) => channel.type === 'whatsapp' && channel.status === 'connected'),
        )
      })
      .catch((caught: unknown) => {
        if (cancelled) return
        if (isProductNotEnabledError(caught)) {
          setProductLocked(true)
        } else if (caught instanceof ApiError && (caught.code === 'store_not_found' || caught.status === 404)) {
          setNeedsCreate(true)
          Promise.all([
            getPaymentIntegration().catch(() => null),
            getChannels().catch(() => []),
          ]).then(([payment, channels]) => {
            if (cancelled) return
            setMpConfigured(payment?.configured ?? false)
            setHasEmailChannel(channels.some((channel) => channel.type === 'email'))
            setWhatsappConnected(
              channels.some(
                (channel) => channel.type === 'whatsapp' && channel.status === 'connected',
              ),
            )
          })
        } else {
          setLoadError(storeErrorMessage(caught, 'No se pudo cargar la configuración.'))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function persist(overrides?: {
    status?: Store['status']
    name?: string
    slug?: string
  }): Promise<Store | null> {
    const trimmedName = (overrides?.name ?? name).trim()
    const trimmedSlug = slugify((overrides?.slug ?? slug).trim() || trimmedName)
    if (!trimmedName || !trimmedSlug) {
      setSaveError('Nombre y slug son obligatorios.')
      return null
    }
    if (!pickupEnabled && !shippingEnabled) {
      setSaveError('Habilitá al menos un método de entrega.')
      return null
    }
    const cost = Number(shippingCost)
    if (shippingEnabled && (!Number.isFinite(cost) || cost < 0)) {
      setSaveError('El costo de envío tiene que ser un número válido.')
      return null
    }
    const saved = await saveStore({
      name: trimmedName,
      slug: trimmedSlug,
      currency,
      contactEmail: contactEmail.trim() || null,
      contactPhone: contactPhone.trim() || null,
      status: overrides?.status ?? store?.status ?? 'draft',
      pickupEnabled,
      pickupAddress: pickupEnabled ? pickupAddress.trim() || null : null,
      shippingEnabled,
      shippingCost: Number.isFinite(cost) ? cost : 0,
      notifyEmail,
      notifyWhatsApp,
    })
    applyStore(saved)
    setNeedsCreate(false)
    setSaveError(null)
    return saved
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    setSaveError(null)
    setSaving(true)
    try {
      await persist()
      toast.success('Configuración guardada.')
    } catch (caught) {
      setSaveError(storeErrorMessage(caught, 'No se pudo guardar.'))
    } finally {
      setSaving(false)
    }
  }

  async function setPublished(next: Store['status']) {
    setSaveError(null)
    setPublishing(true)
    try {
      const saved = await persist({ status: next })
      if (saved) {
        toast.success(next === 'published' ? 'Tienda publicada.' : 'Tienda en borrador.')
      }
    } catch (caught) {
      setSaveError(storeErrorMessage(caught, 'No se pudo actualizar la publicación.'))
    } finally {
      setPublishing(false)
    }
  }

  async function onCopyLink() {
    if (!store) return
    const ok = await copyText(publicStoreUrl(store.slug))
    if (ok) {
      setCopied(true)
      toast.success('Link copiado.')
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error('No se pudo copiar el link.')
    }
  }

  if (productLocked) {
    return <ProductLockedEmpty eyebrow="Tienda" title="Ajustes de la tienda" />
  }

  if (loading) {
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">Ajustes de la tienda</h1>
          </div>
        </div>
        <ListSkeleton rows={4} />
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">Ajustes de la tienda</h1>
          </div>
        </div>
        <p className="form-error" role="alert">
          {loadError}
        </p>
      </div>
    )
  }

  const published = store?.status === 'published'
  const storeUrl = store ? publicStoreUrl(store.slug) : null

  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Tienda</p>
          <h1 className="h1">Ajustes de la tienda</h1>
          <p className="muted">
            {needsCreate
              ? 'Todavía no hay tienda: guardá para crearla.'
              : 'Datos, entregas y publicación de tu tienda.'}
          </p>
        </div>
      </div>

      <section className="card store-settings-card">
        <form className="store-form" onSubmit={(event) => void onSubmit(event)}>
          <label className="field">
            <span>Nombre</span>
            <div className="control">
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} required />
            </div>
          </label>

          <label className="field">
            <span>Slug</span>
            <div className="control">
              <input
                type="text"
                value={slug}
                onChange={(e) => setSlug(slugify(e.target.value))}
                required
              />
            </div>
            <p className="muted field-note">
              Vista previa: <code>…/t/{slug || 'tu-tienda'}</code>
            </p>
          </label>

          <label className="field">
            <span>Moneda</span>
            <div className="control select">
              <select value={currency} onChange={(e) => setCurrency(e.target.value)} aria-label="Moneda">
                <option value="ARS">ARS</option>
                <option value="USD">USD</option>
              </select>
            </div>
          </label>

          <label className="field">
            <span>Email de contacto</span>
            <div className="control">
              <input
                type="email"
                value={contactEmail}
                onChange={(e) => setContactEmail(e.target.value)}
                placeholder="hola@tutienda.com"
              />
            </div>
          </label>

          <label className="field">
            <span>Teléfono de contacto</span>
            <div className="control">
              <input
                type="tel"
                value={contactPhone}
                onChange={(e) => setContactPhone(e.target.value)}
                placeholder="+54 11 …"
              />
            </div>
          </label>

          <div className="store-settings-section">
            <h2 className="h3">Entregas</h2>
            <p className="muted">Al menos un método tiene que quedar habilitado.</p>

            <label className="store-switch">
              <input
                type="checkbox"
                role="switch"
                checked={pickupEnabled}
                onChange={(e) => setPickupEnabled(e.target.checked)}
              />
              <span>Retiro en el local</span>
            </label>
            {pickupEnabled ? (
              <label className="field">
                <span>Dirección de retiro</span>
                <div className="control">
                  <input
                    type="text"
                    value={pickupAddress}
                    onChange={(e) => setPickupAddress(e.target.value)}
                    placeholder="Calle, ciudad…"
                  />
                </div>
              </label>
            ) : null}

            <label className="store-switch">
              <input
                type="checkbox"
                role="switch"
                checked={shippingEnabled}
                onChange={(e) => setShippingEnabled(e.target.checked)}
              />
              <span>Envío a domicilio</span>
            </label>
            {shippingEnabled ? (
              <label className="field">
                <span>Costo fijo de envío</span>
                <div className="store-price-input">
                  <span className="store-price-prefix" aria-hidden="true">
                    $
                  </span>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={shippingCost}
                    onChange={(e) => setShippingCost(e.target.value)}
                    aria-label="Costo de envío"
                  />
                </div>
              </label>
            ) : null}
          </div>

          <div className="store-settings-section">
            <h2 className="h3">Avisos al comprador</h2>
            <p className="muted">
              Se avisa cuando el pago se confirma, el pedido se envía o queda listo para retirar,
              se entrega o se cancela.
            </p>

            <label className="store-switch">
              <input
                type="checkbox"
                role="switch"
                checked={notifyEmail}
                onChange={(e) => setNotifyEmail(e.target.checked)}
              />
              <span>Por email</span>
            </label>
            {!hasEmailChannel ? (
              <p className="muted field-note">
                No tenés un canal de email propio: se usa el email de la plataforma.
              </p>
            ) : null}

            <label
              className={`store-switch${whatsappConnected || notifyWhatsApp ? '' : ' is-disabled'}`}
            >
              <input
                type="checkbox"
                role="switch"
                checked={notifyWhatsApp}
                disabled={!whatsappConnected && !notifyWhatsApp}
                onChange={(e) => setNotifyWhatsApp(e.target.checked)}
              />
              <span>Por WhatsApp</span>
            </label>
            {!whatsappConnected ? (
              <p className="muted field-note">
                {notifyWhatsApp
                  ? 'WhatsApp está desconectado: los avisos por WhatsApp van a fallar hasta que lo reconectes.'
                  : 'Conectá WhatsApp para avisar por ese canal.'}{' '}
                <Link className="link-underline" to="/configuracion?tab=channels">
                  Ir a canales
                </Link>
              </p>
            ) : null}
          </div>

          {saveError ? (
            <p className="form-error" role="alert">
              {saveError}
            </p>
          ) : null}

          <button type="submit" className="btn btn-ink" disabled={saving || publishing}>
            {saving ? 'Guardando…' : 'Guardar'}
          </button>
        </form>
      </section>

      <section className="card store-settings-card store-form">
        <div>
          <h2 className="h3">Publicación</h2>
          <p className="muted">
            Estado actual:{' '}
            <span className={published ? 'tag tag-sage' : 'tag tag-neutral'}>
              {published ? 'Publicada' : 'Borrador'}
            </span>
          </p>
        </div>

        {mpConfigured === false ? (
          <div className="store-banner" role="status">
            Para cobrar online conectá Mercado Pago.{' '}
            <Link className="link-underline" to="/configuracion?tab=integrations">
              Ir a integraciones
            </Link>
          </div>
        ) : null}

        <div className="store-side-actions">
          {published ? (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={publishing || saving || needsCreate}
              onClick={() => void setPublished('draft')}
            >
              {publishing ? 'Guardando…' : 'Pasar a borrador'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ink"
              disabled={publishing || saving || needsCreate}
              onClick={() => void setPublished('published')}
            >
              {publishing ? 'Publicando…' : 'Publicar tienda'}
            </button>
          )}
        </div>

        {published && storeUrl ? (
          <div className="store-publish-link">
            <p className="muted">
              Tu tienda: <code>{storeUrl}</code>
            </p>
            <div className="store-side-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void onCopyLink()}>
                {copied ? 'Copiado' : 'Copiar'}
              </button>
              <a className="btn btn-ink btn-sm" href={storeUrl} target="_blank" rel="noreferrer">
                Abrir tienda
              </a>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  )
}
