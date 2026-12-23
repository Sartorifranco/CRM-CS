import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useConfirm } from './ConfirmDialog.tsx'
import { useToast } from '../context/ToastContext.tsx'
import {
  ApiError,
  authorizeMercadoLibre,
  connectMercadoLibre,
  disconnectMercadoLibre,
  getMercadoLibreDetails,
} from '../lib/api.ts'
import { type Channel } from '../pages/SettingsPage.tsx'
import { ChannelIcon } from './ChannelIcon.tsx'

/** Página propia a la que vuelve Mercado Libre; solo sirve si el panel está en https. */
const CALLBACK_PATH = '/mercadolibre/vuelta'
/** Sin dominio propio: una página cualquiera en https, y se copia la dirección a mano. */
const MANUAL_REDIRECT = 'https://www.google.com/'

function defaultRedirectUri(): string {
  return window.location.protocol === 'https:' ? `${window.location.origin}${CALLBACK_PATH}` : MANUAL_REDIRECT
}

function statusTag(status: Channel['status']) {
  if (status === 'connected') return { label: 'Conectada', className: 'tag tag-sage' }
  if (status === 'error') return { label: 'Volvé a autorizar', className: 'tag tag-red' }
  return { label: 'Sin autorizar', className: 'tag tag-neutral' }
}

function message(caught: unknown, fallback: string): string {
  return caught instanceof ApiError ? caught.message : fallback
}

interface AccountCardProps {
  channel: Channel | null
  onChannelUpdate: (channel: Channel) => void
  onCancel?: () => void
}

function MercadoLibreAccount({ channel, onChannelUpdate, onCancel }: AccountCardProps) {
  const toast = useToast()
  const confirm = useConfirm()
  const [open, setOpen] = useState(!channel || channel.status !== 'connected')
  const [name, setName] = useState(channel?.name ?? '')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [hasSecret, setHasSecret] = useState(false)
  const [redirectUri, setRedirectUri] = useState(defaultRedirectUri())
  const [pendingId, setPendingId] = useState<string | null>(channel?.id ?? null)
  const [authUrl, setAuthUrl] = useState<string | null>(null)
  const [returnedUrl, setReturnedUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Al reconectar se completan los datos de la app que ya estaban guardados.
  useEffect(() => {
    if (!channel?.id || !open) return
    let cancelled = false
    getMercadoLibreDetails(channel.id)
      .then((details) => {
        if (cancelled) return
        if (details.clientId) setClientId(details.clientId)
        if (details.redirectUri) setRedirectUri(details.redirectUri)
        setHasSecret(details.hasSecret)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [channel?.id, open])

  const handleAuthorize = useCallback(
    async (event: FormEvent) => {
      event.preventDefault()
      setError(null)
      setBusy(true)
      try {
        const data = await authorizeMercadoLibre({
          ...(pendingId ? { channelId: pendingId } : {}),
          ...(name.trim() ? { name: name.trim() } : {}),
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
          redirectUri: redirectUri.trim(),
        })
        setPendingId(data.channelId)
        setAuthUrl(data.authUrl)
        setClientSecret('')
        setHasSecret(true)
        window.open(data.authUrl, '_blank', 'noopener')
      } catch (caught) {
        setError(message(caught, 'No se pudo preparar la autorización.'))
      } finally {
        setBusy(false)
      }
    },
    [pendingId, name, clientId, clientSecret, redirectUri],
  )

  const handleConnect = useCallback(
    async (event: FormEvent) => {
      event.preventDefault()
      if (!pendingId) return
      setError(null)
      setBusy(true)
      try {
        const data = await connectMercadoLibre(returnedUrl.trim(), pendingId)
        onChannelUpdate({
          id: data.channelId,
          type: 'mercadolibre',
          status: 'connected',
          name: name.trim() || data.nickname,
          account: data.nickname,
        })
        toast.success(`Mercado Libre conectado: ${data.nickname}.`)
        setOpen(false)
        setAuthUrl(null)
        setReturnedUrl('')
      } catch (caught) {
        setError(message(caught, 'No se pudo conectar la cuenta.'))
      } finally {
        setBusy(false)
      }
    },
    [pendingId, returnedUrl, name, onChannelUpdate, toast],
  )

  const handleDisconnect = useCallback(async () => {
    if (!channel) return
    const accepted = await confirm({
      title: 'Desconectar Mercado Libre',
      message: 'Dejan de entrar preguntas y mensajes de esta cuenta hasta que la autorices de nuevo.',
      confirmLabel: 'Desconectar',
      tone: 'danger',
    })
    if (!accepted) return
    setBusy(true)
    try {
      await disconnectMercadoLibre(channel.id)
      onChannelUpdate({ ...channel, status: 'disconnected' })
      toast.success('Mercado Libre desconectado.')
    } catch (caught) {
      toast.error(message(caught, 'No se pudo desconectar.'))
    } finally {
      setBusy(false)
    }
  }, [channel, confirm, onChannelUpdate, toast])

  const status = channel?.status ?? 'disconnected'
  const tag = statusTag(status)
  const title = channel?.name?.trim() || channel?.account || (channel ? 'Mercado Libre' : 'Conectar Mercado Libre')
  const manual = !redirectUri.startsWith(window.location.origin)

  return (
    <div className="card settings-section channel-settings-card">
      <div className="channel-card-head">
        <ChannelIcon channel="mercadolibre" />
        <div className="channel-card-copy">
          <h3 className="h3">{channel ? `Mercado Libre · ${title}` : title}</h3>
          <p className="muted">
            {channel?.account
              ? `Cuenta ${channel.account}: preguntas de tus publicaciones y mensajes de tus ventas.`
              : 'Respondé las preguntas de tus publicaciones y los mensajes de tus ventas desde la bandeja.'}
          </p>
        </div>
        {channel ? <span className={tag.className}>{tag.label}</span> : null}
        {channel && status === 'connected' ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleDisconnect} disabled={busy}>
            Desconectar
          </button>
        ) : null}
        {channel && !open ? (
          <button type="button" className="btn btn-ink btn-sm" onClick={() => setOpen(true)}>
            {status === 'connected' ? 'Volver a autorizar' : 'Autorizar'}
          </button>
        ) : null}
        {!channel && onCancel ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
            Cancelar
          </button>
        ) : null}
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      {open ? (
        <>
          <ol className="ml-steps">
            <li>
              Entrá a{' '}
              <a href="https://developers.mercadolibre.com.ar/devcenter" target="_blank" rel="noreferrer">
                developers.mercadolibre.com.ar
              </a>{' '}
              con la cuenta del negocio y creá una aplicación. En <b>URI de redirect</b> poné exactamente{' '}
              <code>{redirectUri || MANUAL_REDIRECT}</code> y marcá los permisos de <b>preguntas</b> y{' '}
              <b>mensajes postventa</b>.
            </li>
            <li>Copiá acá el <b>App ID</b> y la <b>Clave secreta</b> de esa aplicación y tocá Autorizar.</li>
            <li>
              {manual
                ? 'Aceptá en Mercado Libre. Te va a llevar a otra página: copiá la dirección completa de la barra del navegador y pegala abajo.'
                : 'Aceptá en Mercado Libre y vas a volver acá con la cuenta conectada.'}
            </li>
          </ol>

          <form className="settings-form" onSubmit={(event) => void handleAuthorize(event)}>
            <label htmlFor={`ml-name-${channel?.id ?? 'nueva'}`}>Nombre para reconocerla (opcional)</label>
            <input
              type="text"
              id={`ml-name-${channel?.id ?? 'nueva'}`}
              value={name}
              maxLength={60}
              placeholder="Tienda oficial, Repuestos…"
              onChange={(event) => setName(event.target.value)}
            />
            <label htmlFor={`ml-client-${channel?.id ?? 'nueva'}`}>App ID</label>
            <input
              type="text"
              id={`ml-client-${channel?.id ?? 'nueva'}`}
              value={clientId}
              inputMode="numeric"
              autoComplete="off"
              required
              onChange={(event) => setClientId(event.target.value)}
            />
            <label htmlFor={`ml-secret-${channel?.id ?? 'nueva'}`}>Clave secreta</label>
            <input
              id={`ml-secret-${channel?.id ?? 'nueva'}`}
              type="password"
              value={clientSecret}
              autoComplete="off"
              placeholder={hasSecret ? 'Guardada. Dejala vacía para usar la misma.' : ''}
              required={!hasSecret}
              onChange={(event) => setClientSecret(event.target.value)}
            />
            <label htmlFor={`ml-redirect-${channel?.id ?? 'nueva'}`}>URI de redirect</label>
            <input
              type="text"
              id={`ml-redirect-${channel?.id ?? 'nueva'}`}
              value={redirectUri}
              required
              onChange={(event) => setRedirectUri(event.target.value)}
            />
            <button type="submit" className="btn btn-ink" disabled={busy || !clientId.trim()}>
              {busy && !authUrl ? 'Preparando…' : 'Autorizar en Mercado Libre'}
            </button>
          </form>

          {authUrl ? (
            <form className="settings-form" onSubmit={(event) => void handleConnect(event)}>
              <p className="muted">
                Si no se abrió solo, <a href={authUrl} target="_blank" rel="noreferrer">abrí la autorización acá</a>.
              </p>
              <label htmlFor={`ml-return-${pendingId ?? 'nueva'}`}>Dirección a la que te llevó Mercado Libre</label>
              <input
                type="text"
                id={`ml-return-${pendingId ?? 'nueva'}`}
                value={returnedUrl}
                placeholder={`${MANUAL_REDIRECT}?code=TG-…&state=…`}
                autoComplete="off"
                required
                onChange={(event) => setReturnedUrl(event.target.value)}
              />
              <button type="submit" className="btn btn-ink" disabled={busy || !returnedUrl.trim()}>
                {busy ? 'Conectando…' : 'Conectar cuenta'}
              </button>
            </form>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

interface MercadoLibreSettingsProps {
  channels: Channel[]
  onChannelUpdate: (channel: Channel) => void
}

/** Todas las cuentas de Mercado Libre de la empresa y el formulario para sumar otra. */
export function MercadoLibreSettings({ channels, onChannelUpdate }: MercadoLibreSettingsProps) {
  const [adding, setAdding] = useState(false)

  if (channels.length === 0) {
    return <MercadoLibreAccount channel={null} onChannelUpdate={onChannelUpdate} />
  }
  return (
    <>
      {channels.map((channel) => (
        <MercadoLibreAccount key={channel.id} channel={channel} onChannelUpdate={onChannelUpdate} />
      ))}
      {adding ? (
        <MercadoLibreAccount
          channel={null}
          onChannelUpdate={(channel) => {
            onChannelUpdate(channel)
            setAdding(false)
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <button type="button" className="btn btn-ghost channel-add" onClick={() => setAdding(true)}>
          + Agregar otra cuenta de Mercado Libre
        </button>
      )}
    </>
  )
}
