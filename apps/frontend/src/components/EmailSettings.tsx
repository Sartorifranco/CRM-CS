import { useState, type FormEvent, useCallback, useEffect } from 'react'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { ApiError, disconnectEmail, apiFetch, testEmailConnection } from '../lib/api.ts'
import { type Channel } from '../pages/SettingsPage.tsx'
import { ChannelIcon } from './ChannelIcon.tsx'

interface EmailSettingsProps {
  channel: Channel | null
  onChannelUpdate: (updatedChannel: Channel) => void
}

const GMAIL_IMAP_HOST = 'imap.gmail.com'
const GMAIL_IMAP_PORT = 993
const GMAIL_SMTP_HOST = 'smtp.gmail.com'
const GMAIL_SMTP_PORT = 465

const YAHOO_IMAP_HOST = 'imap.mail.yahoo.com'
const YAHOO_IMAP_PORT = 993
const YAHOO_SMTP_HOST = 'smtp.mail.yahoo.com'
const YAHOO_SMTP_PORT = 465

export function EmailSettings({ channel, onChannelUpdate }: EmailSettingsProps) {
  const toast = useToast()
  const confirm = useConfirm()
  const [selectedProvider, setSelectedProvider] = useState<
    'gmail' | 'yahoo' | 'outlook' | 'other'
  >('gmail')
  const [imapHost, setImapHost] = useState(GMAIL_IMAP_HOST)
  const [imapPort, setImapPort] = useState<number | ''>(GMAIL_IMAP_PORT)
  const [smtpHost, setSmtpHost] = useState(GMAIL_SMTP_HOST)
  const [smtpPort, setSmtpPort] = useState<number | ''>(GMAIL_SMTP_PORT)
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('') // Password should not be pre-filled
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [isConnecting, setIsConnecting] = useState(false)
  const [isTestingConnection, setIsTestingConnection] = useState(false)
  const [isDisconnecting, setIsDisconnecting] = useState(false)

  // Effect para manejar los valores por defecto de host/port y limpiar mensajes al cambiar de proveedor
  useEffect(() => {
    setError(null)
    setSuccess(null)

    switch (selectedProvider) {
      case 'gmail':
        setImapHost(GMAIL_IMAP_HOST)
        setImapPort(GMAIL_IMAP_PORT)
        setSmtpHost(GMAIL_SMTP_HOST)
        setSmtpPort(GMAIL_SMTP_PORT)
        break
      case 'yahoo':
        setImapHost(YAHOO_IMAP_HOST)
        setImapPort(YAHOO_IMAP_PORT)
        setSmtpHost(YAHOO_SMTP_HOST)
        setSmtpPort(YAHOO_SMTP_PORT)
        break
      case 'other':
        setImapHost('')
        setImapPort('')
        setSmtpHost('')
        setSmtpPort('')
        break
      case 'outlook':
        // No hay campos para configurar, el formulario se oculta
        break
    }
  }, [selectedProvider])

  // Effect para mostrar el mensaje de éxito basado en el estado del canal
  useEffect(() => {
    if (channel?.type === 'email' && channel.status === 'connected') {
      setSuccess('Email conectado correctamente.')
    } else if (success === 'Email conectado correctamente.') {
      // Limpiar si estaba conectado pero el canal ya no lo está
      setSuccess(null)
    }
  }, [channel])

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setError(null)
      setSuccess(null)
      setIsConnecting(true)

      if (selectedProvider === 'outlook') {
        setError('Microsoft Outlook/Hotmail no se puede conectar con contraseña.')
        setIsConnecting(false)
        return
      }

      if (!imapHost || !imapPort || !smtpHost || !smtpPort || !user || !password) {
        setError('Todos los campos son obligatorios.')
        setIsConnecting(false)
        return
      }

      try {
        const body = {
          channelId: channel?.id, // Reuse channelId if it exists
          imapHost,
          imapPort: Number(imapPort),
          smtpHost,
          smtpPort: Number(smtpPort),
          user,
          password,
        }
        const data = await apiFetch<{ channelId: string; status: Channel['status'] }>(
          '/channels/email/connect',
          {
            method: 'POST',
            body: JSON.stringify(body),
          },
        )
        onChannelUpdate({ id: data.channelId, type: 'email', status: data.status }) // Update channel state
        setSuccess('Email conectado correctamente.')
        setPassword('')
        toast.success('Email conectado.')
      } catch (caught) {
        setError(
          caught instanceof ApiError
            ? caught.message
            : 'Error al conectar el canal de Email.',
        )
        console.error('Error connecting Email:', caught)
      } finally {
        setIsConnecting(false)
      }
    },
    [channel?.id, imapHost, imapPort, smtpHost, smtpPort, user, password, onChannelUpdate, toast, selectedProvider],
  )

  const handleTestConnection = useCallback(async () => {
    setError(null)
    setSuccess(null)
    setIsTestingConnection(true)

    if (selectedProvider === 'outlook') {
      setError('Microsoft Outlook/Hotmail no se puede conectar con contraseña.')
      setIsTestingConnection(false)
      return
    }

    if (!imapHost || !imapPort || !smtpHost || !smtpPort || !user || !password) {
      setError('Todos los campos son obligatorios para probar la conexión.')
      setIsTestingConnection(false)
      return
    }

    try {
      const body = {
        imapHost,
        imapPort: Number(imapPort),
        smtpHost,
        smtpPort: Number(smtpPort),
        user,
        password,
      }
      await testEmailConnection(body)
      setSuccess('La conexión funciona. Ya podés conectar.')
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : 'Error al probar la conexión de Email.',
      )
      console.error('Error testing Email connection:', caught)
    } finally {
      setIsTestingConnection(false)
    }
  }, [imapHost, imapPort, smtpHost, smtpPort, user, password, selectedProvider])

  const handleDisconnect = useCallback(async () => {
    if (!channel?.id) return
    const accepted = await confirm({
      title: 'Desconectar email',
      message: '¿Desconectar el canal de Email?',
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
      const data = await disconnectEmail()
      onChannelUpdate({ id: data.channelId, type: 'email', status: data.status as Channel['status'] })
      setSuccess('Email desconectado correctamente.')
      toast.success('Email desconectado.')
      // Solo se limpian las credenciales: los servidores quedan con el proveedor elegido
      // (si se vaciaran con Gmail/Yahoo, los campos ocultos impedirían volver a conectar).
      setUser('')
      setPassword('')
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'Error al desconectar el canal de Email.'
      setError(message)
      toast.error(message)
      console.error('Error disconnecting Email:', caught)
    } finally {
      setIsDisconnecting(false)
    }
  }, [channel?.id, onChannelUpdate, toast, confirm])

  const isConnected = channel?.type === 'email' && channel.status === 'connected'
  const statusClass = isConnected ? 'tag tag-sage' : 'tag tag-neutral'
  const statusLabel = isConnected ? 'Conectado' : 'Desconectado'

  const disableForm = isConnecting || isTestingConnection || isDisconnecting

  return (
    <div className="card settings-section channel-settings-card">
      <div className="channel-card-head">
        <ChannelIcon channel="email" />
        <div className="channel-card-copy">
          <h3 className="h3">Email</h3>
          <p className="muted">Conectá el correo del negocio para recibir y responder emails desde Kora.</p>
        </div>
        <span className={statusClass}>{statusLabel}</span>
        {isConnected ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleDisconnect}
            disabled={disableForm}
          >
            {isDisconnecting ? 'Desconectando…' : 'Desconectar'}
          </button>
        ) : null}
      </div>

      {error && <p className="form-error" role="alert">{error}</p>}
      {success && <p className="form-success" role="status">{success}</p>}

      <div className="field">
        <label htmlFor="emailProvider">¿Qué correo usás?</label>
        <div className="control select">
          <select
            id="emailProvider"
            value={selectedProvider}
            onChange={(e) => setSelectedProvider(e.target.value as typeof selectedProvider)}
            disabled={disableForm}
          >
            <option value="gmail">Gmail</option>
            <option value="yahoo">Yahoo</option>
            <option value="outlook">Outlook / Hotmail</option>
            <option value="other">Otro</option>
          </select>
        </div>
      </div>

      {selectedProvider === 'outlook' ? (
        <p className="muted">
          Microsoft ya no permite conectar Outlook y Hotmail con contraseña. Vamos a sumar la conexión con tu cuenta de Microsoft más adelante. Mientras tanto podés usar otro correo.
        </p>
      ) : (
        <form onSubmit={handleSubmit} className="settings-form">
          {selectedProvider === 'gmail' && (
            <p className="muted">
              Gmail pide una contraseña de aplicación: activá la verificación en dos pasos y creala en{' '}
              <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">
                myaccount.google.com/apppasswords
              </a>
              . Pegala acá en lugar de tu contraseña.
            </p>
          )}
          {selectedProvider === 'yahoo' && (
            <p className="muted">
              Yahoo pide una contraseña de aplicación: generala en{' '}
              <a href="https://login.yahoo.com/account/security" target="_blank" rel="noreferrer">
                Seguridad de la cuenta → Generar contraseña de aplicación
              </a>
              .
            </p>
          )}

          {selectedProvider === 'other' && (
            <>
              <label htmlFor="imapHost">Servidor de entrada (IMAP)</label>
              <input
                id="imapHost"
                type="text"
                value={imapHost}
                onChange={(e) => setImapHost(e.target.value)}
                required
                disabled={disableForm}
              />

              <label htmlFor="imapPort">Puerto de entrada</label>
              <input
                id="imapPort"
                type="number"
                value={imapPort}
                onChange={(e) => setImapPort(Number(e.target.value))}
                required
                disabled={disableForm}
              />

              <label htmlFor="smtpHost">Servidor de salida (SMTP)</label>
              <input
                id="smtpHost"
                type="text"
                value={smtpHost}
                onChange={(e) => setSmtpHost(e.target.value)}
                required
                disabled={disableForm}
              />

              <label htmlFor="smtpPort">Puerto de salida</label>
              <input
                id="smtpPort"
                type="number"
                value={smtpPort}
                onChange={(e) => setSmtpPort(Number(e.target.value))}
                required
                disabled={disableForm}
              />
            </>
          )}

          <label htmlFor="emailUser">
            {selectedProvider === 'other' ? 'Usuario' : 'Tu email'}
          </label>
          <input
            id="emailUser"
            type="text"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            autoComplete="username"
            required
            disabled={disableForm}
          />

          <label htmlFor="emailPassword">
            {selectedProvider === 'other' ? 'Contraseña' : 'Contraseña de aplicación'}
          </label>
          <input
            id="emailPassword"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
            disabled={disableForm}
          />

          <div className="form-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={handleTestConnection}
              disabled={disableForm}
            >
              {isTestingConnection ? 'Probando…' : 'Probar conexión'}
            </button>
            <button type="submit" className="btn btn-ink" disabled={disableForm}>
              {isConnecting ? 'Conectando…' : 'Conectar Email'}
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
