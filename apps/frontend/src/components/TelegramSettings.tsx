import { useCallback, useState, type FormEvent } from 'react'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { ApiError, connectTelegram, disconnectTelegram } from '../lib/api.ts'
import { type Channel } from '../pages/SettingsPage.tsx'
import { ChannelIcon } from './ChannelIcon.tsx'

interface TelegramSettingsProps {
  channel: Channel | null
  onChannelUpdate: (updatedChannel: Channel) => void
}

function statusMeta(channel: Channel | null) {
  if (!channel || channel.status === 'disconnected') {
    return { label: 'Desconectado', className: 'tag tag-neutral' }
  }
  if (channel.status === 'connected') {
    return { label: 'Conectado', className: 'tag tag-sage' }
  }
  if (channel.status === 'error') {
    return { label: 'Error', className: 'tag tag-red' }
  }
  if (channel.status === 'pending_qr') {
    return { label: 'Pendiente', className: 'tag tag-amber' }
  }
  return { label: 'Desconectado', className: 'tag tag-neutral' }
}

export function TelegramSettings({ channel, onChannelUpdate }: TelegramSettingsProps) {
  const toast = useToast()
  const confirm = useConfirm()
  const [botToken, setBotToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [isConnecting, setIsConnecting] = useState(false)
  const [isDisconnecting, setIsDisconnecting] = useState(false)

  const isConnected = channel?.type === 'telegram' && channel.status === 'connected'
  const tag = statusMeta(channel)

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setError(null)
      setSuccess(null)
      const token = botToken.trim()
      if (!token) {
        setError('Pegá el token que te da @BotFather.')
        return
      }
      setIsConnecting(true)
      try {
        const data = await connectTelegram(token)
        onChannelUpdate({
          id: data.channelId,
          type: 'telegram',
          status: data.status as Channel['status'],
        })
        setBotToken('')
        setSuccess('Telegram conectado.')
        toast.success('Telegram conectado.')
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo conectar Telegram.')
      } finally {
        setIsConnecting(false)
      }
    },
    [botToken, onChannelUpdate, toast],
  )

  const handleDisconnect = useCallback(async () => {
    if (!channel?.id) {
      return
    }
    const accepted = await confirm({
      title: 'Desconectar Telegram',
      message: '¿Desconectar el bot de Telegram? Deja de entrar mensajes nuevos hasta que lo conectes de nuevo.',
      confirmLabel: 'Desconectar',
      tone: 'danger',
    })
    if (!accepted) {
      return
    }
    setIsDisconnecting(true)
    setError(null)
    setSuccess(null)
    try {
      const data = await disconnectTelegram()
      onChannelUpdate({
        id: data.channelId,
        type: 'telegram',
        status: data.status as Channel['status'],
      })
      setSuccess('Telegram desconectado.')
      toast.success('Telegram desconectado.')
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'No se pudo desconectar Telegram.'
      setError(message)
      toast.error(message)
    } finally {
      setIsDisconnecting(false)
    }
  }, [channel?.id, onChannelUpdate, toast, confirm])

  return (
    <div className="card settings-section channel-settings-card">
      <div className="channel-card-head">
        <ChannelIcon channel="telegram" />
        <div className="channel-card-copy">
          <h3 className="h3">Telegram</h3>
          <p className="muted">Conectá un bot de @BotFather para recibir mensajes.</p>
        </div>
        <span className={tag.className}>{tag.label}</span>
        {isConnected ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleDisconnect}
            disabled={isDisconnecting || isConnecting}
          >
            {isDisconnecting ? 'Desconectando…' : 'Desconectar'}
          </button>
        ) : null}
      </div>

      <p className="muted">
        Abrí Telegram, buscá @BotFather, mandale /newbot, seguí los pasos, y pegá acá el token que te
        da. No hace falta ninguna cuenta de desarrollador ni aprobación.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {success && (
        <p className="form-success" role="status">
          {success}
        </p>
      )}

      <form onSubmit={handleSubmit} className="settings-form">
        <label htmlFor="telegram-bot-token">Token del bot</label>
        <input
          id="telegram-bot-token"
          type="password"
          value={botToken}
          onChange={(event) => setBotToken(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          placeholder="123456789:AAH..."
          disabled={isConnecting || isDisconnecting}
        />
        <button type="submit" className="btn btn-ink" disabled={isConnecting || isDisconnecting}>
          {isConnecting ? 'Conectando…' : 'Conectar Telegram'}
        </button>
      </form>
    </div>
  )
}
