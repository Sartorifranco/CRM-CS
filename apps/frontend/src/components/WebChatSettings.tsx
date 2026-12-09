import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ApiError, connectWebChat, disconnectWebChat } from '../lib/api.ts'
import { useAuth } from '../context/AuthContext.tsx'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { type Channel } from '../pages/SettingsPage.tsx'
import { ChannelIcon } from './ChannelIcon.tsx'

const DEFAULT_GREETING = 'Hola, ¿en qué podemos ayudarte?'
const DEFAULT_ACCENT = '#17160F'

interface WebChatSettingsProps {
  channel: Channel | null
  onChannelUpdate: (updatedChannel: Channel) => void
}

export function WebChatSettings({ channel, onChannelUpdate }: WebChatSettingsProps) {
  const toast = useToast()
  const confirm = useConfirm()
  const { tenantId } = useAuth()
  const [greeting, setGreeting] = useState(channel?.greeting || DEFAULT_GREETING)
  const [accentColor, setAccentColor] = useState(channel?.accentColor || DEFAULT_ACCENT)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [isDisconnecting, setIsDisconnecting] = useState(false)

  useEffect(() => {
    if (!channel) {
      return
    }
    if (channel.greeting) {
      setGreeting(channel.greeting)
    }
    if (channel.accentColor) {
      setAccentColor(channel.accentColor)
    }
  }, [channel])

  const isConnected = channel?.type === 'webchat' && channel.status === 'connected'
  const snippet = tenantId
    ? `<script src="${window.location.origin}/widget.js" data-tenant="${tenantId}" async></script>`
    : ''

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setError(null)
      setSuccess(null)
      setCopied(false)
      setIsSaving(true)
      try {
        const data = await connectWebChat({
          greeting: greeting.trim(),
          accentColor: accentColor.trim(),
        })
        onChannelUpdate({
          id: data.channelId,
          type: 'webchat',
          status: data.status as Channel['status'],
          greeting: data.greeting,
          accentColor: data.accentColor,
        })
        setSuccess(isConnected ? 'Chat web actualizado.' : 'Chat web activado.')
        toast.success(isConnected ? 'Chat web actualizado.' : 'Chat web activado.')
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo activar el chat web.')
      } finally {
        setIsSaving(false)
      }
    },
    [accentColor, greeting, isConnected, onChannelUpdate, toast],
  )

  const handleDisconnect = useCallback(async () => {
    if (!channel?.id) {
      return
    }
    const accepted = await confirm({
      title: 'Desactivar chat web',
      message: '¿Desactivar el chat web? El widget deja de responder en tu sitio.',
      confirmLabel: 'Desactivar',
      tone: 'danger',
    })
    if (!accepted) {
      return
    }
    setIsDisconnecting(true)
    setError(null)
    setSuccess(null)
    try {
      const data = await disconnectWebChat()
      onChannelUpdate({
        id: data.channelId,
        type: 'webchat',
        status: data.status as Channel['status'],
        greeting,
        accentColor,
      })
      setSuccess('Chat web desactivado.')
      toast.success('Chat web desactivado.')
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'No se pudo desactivar el chat web.'
      setError(message)
      toast.error(message)
    } finally {
      setIsDisconnecting(false)
    }
  }, [accentColor, channel?.id, greeting, onChannelUpdate, toast, confirm])

  const handleCopy = useCallback(async () => {
    if (!snippet) {
      return
    }
    setError(null)
    try {
      await navigator.clipboard.writeText(snippet)
      setCopied(true)
    } catch {
      setCopied(false)
      setError('No se pudo copiar. Seleccioná el código y copialo a mano.')
    }
  }, [snippet])

  return (
    <div className="card settings-section channel-settings-card">
      <div className="channel-card-head">
        <ChannelIcon channel="webchat" />
        <div className="channel-card-copy">
          <h3 className="h3">Chat web</h3>
          <p className="muted">Widget embebible para que escriban desde tu sitio.</p>
        </div>
        <span className={isConnected ? 'tag tag-sage' : 'tag tag-neutral'}>
          {isConnected ? 'Activo' : 'Desactivado'}
        </span>
        {isConnected ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleDisconnect}
            disabled={isDisconnecting || isSaving}
          >
            {isDisconnecting ? 'Desactivando…' : 'Desactivar'}
          </button>
        ) : null}
      </div>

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
        <label htmlFor="webchat-greeting">Mensaje de bienvenida</label>
        <textarea
          id="webchat-greeting"
          className="webchat-greeting"
          value={greeting}
          maxLength={500}
          onChange={(event) => setGreeting(event.target.value)}
        />

        <label htmlFor="webchat-accent">Color de acento</label>
        <div className="webchat-color-row">
          <input
            id="webchat-accent"
            type="color"
            value={/^#[0-9a-fA-F]{6}$/.test(accentColor) ? accentColor : DEFAULT_ACCENT}
            onChange={(event) => setAccentColor(event.target.value)}
            aria-label="Elegir color de acento"
          />
          <input
            type="text"
            value={accentColor}
            maxLength={7}
            spellCheck={false}
            onChange={(event) => setAccentColor(event.target.value)}
            aria-label="Color de acento en hexadecimal"
          />
        </div>

        <div className="webchat-actions">
          <button type="submit" className="btn btn-ink" disabled={isSaving || isDisconnecting}>
            {isSaving ? 'Guardando…' : isConnected ? 'Guardar cambios' : 'Activar chat web'}
          </button>
        </div>
      </form>

      <h4>Código para tu sitio</h4>
      {snippet ? (
        <>
          <p className="muted">
            Pegá este script antes de cerrar el body. El widget pregunta por mensajes nuevos cada
            pocos segundos mientras está abierto.
          </p>
          {!isConnected ? (
            <p className="muted">Activá el chat para que el widget responda.</p>
          ) : null}
          <pre className="webchat-snippet">{snippet}</pre>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleCopy}>
            {copied ? 'Copiado' : 'Copiar código'}
          </button>
        </>
      ) : (
        <p className="muted">Iniciá sesión de nuevo para ver el código del widget.</p>
      )}
    </div>
  )
}
