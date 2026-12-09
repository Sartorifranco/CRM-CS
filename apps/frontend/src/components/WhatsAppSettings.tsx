import { useCallback, useEffect, useRef, useState } from 'react'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { ApiError, apiFetch, disconnectWhatsApp, renameChannel } from '../lib/api.ts'
import { type Channel } from '../pages/SettingsPage.tsx'
import { ChannelIcon } from './ChannelIcon.tsx'

const POLL_INTERVAL_MS = 3000
// Arrancar Chromium y generar el primer QR puede tardar en un servidor chico; después de eso el
// usuario tiene que escanear. Pasado este tiempo cortamos para que pueda reintentar.
const POLL_TIMEOUT_MS = 3 * 60 * 1000

interface QrResponse {
  status: Channel['status']
  qr: string | null
}

interface WhatsAppSettingsProps {
  channel: Channel | null
  onChannelUpdate: (updatedChannel: Channel) => void
  /** Tarjeta para sumar otro número: pide el nombre y crea un canal nuevo al conectar. */
  isNew?: boolean
  onCancelNew?: () => void
}

/** Ejemplos para que se entienda para qué sirve el nombre. */
const NAME_PLACEHOLDER = 'Ventas, Administración, Sucursal centro…'

function statusTag(status: Channel['status'], isConnecting: boolean, hasQr: boolean) {
  if (isConnecting && !hasQr) {
    return { label: 'Conectando…', className: 'tag tag-amber' }
  }
  if (isConnecting || status === 'pending_qr') {
    return { label: 'Esperando QR', className: 'tag tag-amber' }
  }
  if (status === 'connected') {
    return { label: 'Conectado', className: 'tag tag-sage' }
  }
  if (status === 'error') {
    return { label: 'Error', className: 'tag tag-red' }
  }
  return { label: 'Desconectado', className: 'tag tag-neutral' }
}

export function WhatsAppSettings({ channel, onChannelUpdate, isNew = false, onCancelNew }: WhatsAppSettingsProps) {
  const toast = useToast()
  const confirm = useConfirm()
  const [error, setError] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [isSavingName, setIsSavingName] = useState(false)
  const [qrCode, setQrCode] = useState<string | null>(null)
  const [connectingId, setConnectingId] = useState<string | null>(null)
  const [isDisconnecting, setIsDisconnecting] = useState(false)
  const startedAt = useRef<number>(0)
  const title = channel?.name?.trim() ? `WhatsApp · ${channel.name.trim()}` : isNew ? 'Otro número de WhatsApp' : 'WhatsApp'

  const stopConnecting = useCallback(() => {
    setConnectingId(null)
    setQrCode(null)
  }, [])

  // Mientras conecta: consultar estado + QR hasta que quede conectado, falle o se agote el tiempo.
  useEffect(() => {
    if (!connectingId) {
      return
    }
    let cancelled = false

    async function poll(id: string) {
      if (Date.now() - startedAt.current > POLL_TIMEOUT_MS) {
        stopConnecting()
        setError('Se agotó el tiempo para escanear el código. Volvé a intentarlo.')
        return
      }
      try {
        const data = await apiFetch<QrResponse>(`/channels/whatsapp/${id}/qr`)
        if (cancelled) {
          return
        }
        onChannelUpdate({ id, type: 'whatsapp', status: data.status })
        if (data.status === 'connected') {
          stopConnecting()
          toast.success('WhatsApp conectado.')
          return
        }
        if (data.status === 'error') {
          stopConnecting()
          setError('No se pudo iniciar la sesión de WhatsApp. Volvé a intentarlo en unos segundos.')
          return
        }
        setQrCode(data.qr)
      } catch (caught) {
        if (cancelled) {
          return
        }
        stopConnecting()
        setError(caught instanceof ApiError ? caught.message : 'No se pudo consultar el estado de WhatsApp.')
      }
    }

    void poll(connectingId)
    const interval = window.setInterval(() => void poll(connectingId), POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [connectingId, onChannelUpdate, stopConnecting, toast])

  const handleConnect = useCallback(async () => {
    setError(null)
    setQrCode(null)
    try {
      const body = channel?.id
        ? { channelId: channel.id }
        : isNew
          ? { addNew: true, ...(newName.trim() ? { name: newName.trim() } : {}) }
          : {}
      const data = await apiFetch<{ channelId: string; name?: string; status: Channel['status'] }>(
        '/channels/whatsapp/connect',
        { method: 'POST', body: JSON.stringify(body) },
      )
      onChannelUpdate({ id: data.channelId, type: 'whatsapp', name: data.name, status: data.status })
      startedAt.current = Date.now()
      setConnectingId(data.channelId)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo iniciar la conexión con WhatsApp.')
    }
  }, [channel?.id, isNew, newName, onChannelUpdate])

  const handleDisconnect = useCallback(async () => {
    if (!channel?.id) return
    const accepted = await confirm({
      title: 'Desconectar WhatsApp',
      message: `¿Desconectar ${title}? Vas a tener que volver a escanear el código QR.`,
      confirmLabel: 'Desconectar',
      tone: 'danger',
    })
    if (!accepted) {
      return
    }
    setIsDisconnecting(true)
    setError(null)
    try {
      const data = await disconnectWhatsApp(channel.id)
      onChannelUpdate({ id: data.channelId, type: 'whatsapp', status: data.status as Channel['status'] })
      toast.success('WhatsApp desconectado.')
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'No se pudo desconectar WhatsApp.'
      setError(message)
      toast.error(message)
    } finally {
      setIsDisconnecting(false)
    }
  }, [channel?.id, title, onChannelUpdate, toast, confirm])

  const handleSaveName = useCallback(async () => {
    if (!channel?.id) return
    setIsSavingName(true)
    try {
      const updated = await renameChannel(channel.id, nameDraft.trim())
      onChannelUpdate({ ...channel, name: updated.name ?? nameDraft.trim() })
      setEditingName(false)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo cambiar el nombre.')
    } finally {
      setIsSavingName(false)
    }
  }, [channel, nameDraft, onChannelUpdate, toast])

  const isConnecting = connectingId !== null
  const status = channel?.status ?? 'disconnected'
  const tag = statusTag(status, isConnecting, Boolean(qrCode))

  return (
    <div className="card settings-section channel-settings-card">
      <div className="channel-card-head">
        <ChannelIcon channel="whatsapp" />
        <div className="channel-card-copy">
          <h3 className="h3">{title}</h3>
          <p className="muted">
            {isNew
              ? 'Poné un nombre para reconocerlo y escaneá el código con ese teléfono.'
              : 'Vinculá tu número para atender chats desde Kora.'}
          </p>
        </div>
        <span className={tag.className}>{tag.label}</span>
        {status === 'connected' && !isConnecting ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleDisconnect}
            disabled={isDisconnecting}
          >
            {isDisconnecting ? 'Desconectando…' : 'Desconectar'}
          </button>
        ) : null}
        {status !== 'connected' && !isConnecting ? (
          <button type="button" className="btn btn-ink btn-sm" onClick={handleConnect}>
            {status === 'error' || error ? 'Reintentar' : 'Conectar'}
          </button>
        ) : null}
        {isConnecting ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={stopConnecting}>
            Cancelar
          </button>
        ) : null}
        {isNew && !isConnecting && onCancelNew ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancelNew}>
            Cancelar
          </button>
        ) : null}
        {channel && !editingName && !isConnecting ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setNameDraft(channel.name ?? '')
              setEditingName(true)
            }}
          >
            {channel.name?.trim() ? 'Cambiar nombre' : 'Ponerle nombre'}
          </button>
        ) : null}
      </div>

      {isNew && !isConnecting ? (
        <div className="settings-form">
          <label htmlFor="whatsapp-new-name">Nombre del número</label>
          <input
            type="text"
            id="whatsapp-new-name"
            value={newName}
            maxLength={60}
            placeholder={NAME_PLACEHOLDER}
            onChange={(event) => setNewName(event.target.value)}
          />
        </div>
      ) : null}

      {editingName ? (
        <form
          className="settings-form channel-name-form"
          onSubmit={(event) => {
            event.preventDefault()
            void handleSaveName()
          }}
        >
          <input
            type="text"
            value={nameDraft}
            maxLength={60}
            placeholder={NAME_PLACEHOLDER}
            aria-label="Nombre del número"
            autoFocus
            onChange={(event) => setNameDraft(event.target.value)}
          />
          <button type="submit" className="btn btn-ink btn-sm" disabled={isSavingName}>
            {isSavingName ? 'Guardando…' : 'Guardar'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditingName(false)}>
            Cancelar
          </button>
        </form>
      ) : null}

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      {isConnecting && qrCode ? (
        <div className="whatsapp-qr-container">
          <p>
            Abrí WhatsApp en tu teléfono → <b>Dispositivos vinculados</b> → <b>Vincular un dispositivo</b>, y
            escaneá este código. Se renueva solo cada unos segundos.
          </p>
          <img src={qrCode} alt="Código QR para vincular WhatsApp" className="whatsapp-qr-code" />
        </div>
      ) : null}

      {isConnecting && !qrCode ? (
        <p className="muted">Generando el código QR… puede tardar hasta un minuto la primera vez.</p>
      ) : null}
    </div>
  )
}

interface WhatsAppNumbersProps {
  channels: Channel[]
  onChannelUpdate: (updatedChannel: Channel) => void
}

/** Todos los números de WhatsApp de la empresa, cada uno con su sesión, y el botón para sumar otro. */
export function WhatsAppNumbers({ channels, onChannelUpdate }: WhatsAppNumbersProps) {
  const [adding, setAdding] = useState(false)
  // Mientras se escanea el QR del número nuevo, su tarjeta sigue siendo la de "agregar".
  const [newChannelId, setNewChannelId] = useState<string | null>(null)

  const finishAdding = useCallback(() => {
    setAdding(false)
    setNewChannelId(null)
  }, [])

  const handleNewUpdate = useCallback(
    (updated: Channel) => {
      onChannelUpdate(updated)
      setNewChannelId(updated.id)
      if (updated.status === 'connected') {
        finishAdding()
      }
    },
    [onChannelUpdate, finishAdding],
  )

  if (channels.length === 0) {
    return <WhatsAppSettings channel={null} onChannelUpdate={onChannelUpdate} />
  }

  return (
    <>
      {channels
        .filter((channel) => !adding || channel.id !== newChannelId)
        .map((channel) => (
          <WhatsAppSettings key={channel.id} channel={channel} onChannelUpdate={onChannelUpdate} />
        ))}
      {adding ? (
        <WhatsAppSettings
          channel={null}
          isNew
          onChannelUpdate={handleNewUpdate}
          onCancelNew={finishAdding}
        />
      ) : (
        <button type="button" className="btn btn-ghost channel-add" onClick={() => setAdding(true)}>
          + Agregar otro número de WhatsApp
        </button>
      )}
    </>
  )
}
