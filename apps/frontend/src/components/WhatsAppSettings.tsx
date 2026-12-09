import { useCallback, useEffect, useRef, useState } from 'react'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { ApiError, apiFetch, disconnectWhatsApp } from '../lib/api.ts'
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
}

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

export function WhatsAppSettings({ channel, onChannelUpdate }: WhatsAppSettingsProps) {
  const toast = useToast()
  const confirm = useConfirm()
  const [error, setError] = useState<string | null>(null)
  const [qrCode, setQrCode] = useState<string | null>(null)
  const [connectingId, setConnectingId] = useState<string | null>(null)
  const [isDisconnecting, setIsDisconnecting] = useState(false)
  const startedAt = useRef<number>(0)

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
      const data = await apiFetch<{ channelId: string; status: Channel['status'] }>(
        '/channels/whatsapp/connect',
        {
          method: 'POST',
          body: JSON.stringify(channel?.id ? { channelId: channel.id } : {}),
        },
      )
      onChannelUpdate({ id: data.channelId, type: 'whatsapp', status: data.status })
      startedAt.current = Date.now()
      setConnectingId(data.channelId)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo iniciar la conexión con WhatsApp.')
    }
  }, [channel?.id, onChannelUpdate])

  const handleDisconnect = useCallback(async () => {
    if (!channel?.id) return
    const accepted = await confirm({
      title: 'Desconectar WhatsApp',
      message: '¿Desconectar WhatsApp? Vas a tener que volver a escanear el código QR.',
      confirmLabel: 'Desconectar',
      tone: 'danger',
    })
    if (!accepted) {
      return
    }
    setIsDisconnecting(true)
    setError(null)
    try {
      const data = await disconnectWhatsApp()
      onChannelUpdate({ id: data.channelId, type: 'whatsapp', status: data.status as Channel['status'] })
      toast.success('WhatsApp desconectado.')
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'No se pudo desconectar WhatsApp.'
      setError(message)
      toast.error(message)
    } finally {
      setIsDisconnecting(false)
    }
  }, [channel?.id, onChannelUpdate, toast, confirm])

  const isConnecting = connectingId !== null
  const status = channel?.status ?? 'disconnected'
  const tag = statusTag(status, isConnecting, Boolean(qrCode))

  return (
    <div className="card settings-section channel-settings-card">
      <div className="channel-card-head">
        <ChannelIcon channel="whatsapp" />
        <div className="channel-card-copy">
          <h3 className="h3">WhatsApp</h3>
          <p className="muted">Vinculá tu número para atender chats desde Kora.</p>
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
      </div>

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
