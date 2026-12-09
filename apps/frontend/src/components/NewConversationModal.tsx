import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { Modal } from './Modal.tsx'
import { useToast } from '../context/ToastContext.tsx'
import {
  ApiError,
  createOutboundConversation,
  getChannels,
  type Channel,
} from '../lib/api.ts'
import type { Conversation } from '../pages/InboxPage.tsx'

type OutboundChannel = 'whatsapp' | 'email'

const CHANNEL_LABEL: Record<OutboundChannel, string> = {
  whatsapp: 'WhatsApp',
  email: 'Email',
}

interface NewConversationModalProps {
  open: boolean
  onClose: () => void
  onCreated: (conversation: Conversation) => void
}

export function NewConversationModal({ open, onClose, onCreated }: NewConversationModalProps) {
  const toast = useToast()
  const [channels, setChannels] = useState<Channel[]>([])
  const [loadingChannels, setLoadingChannels] = useState(false)
  // Id del número o cuenta elegido: puede haber varios WhatsApp.
  const [channelId, setChannelId] = useState('')
  const [to, setTo] = useState('')
  const [name, setName] = useState('')
  const [subject, setSubject] = useState('')
  const [content, setContent] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const outboundChannels = useMemo(
    () =>
      channels.filter(
        (item): item is Channel & { type: OutboundChannel } =>
          (item.type === 'whatsapp' || item.type === 'email') && item.status === 'connected',
      ),
    [channels],
  )
  const channel: OutboundChannel | '' =
    outboundChannels.find((item) => item.id === channelId)?.type ?? ''

  useEffect(() => {
    if (!open) {
      return
    }
    let cancelled = false
    setLoadingChannels(true)
    setError(null)
    getChannels()
      .then((list) => {
        if (cancelled) {
          return
        }
        setChannels(list)
        const connected = list.filter(
          (item) =>
            (item.type === 'whatsapp' || item.type === 'email') && item.status === 'connected',
        )
        setChannelId((current) =>
          current && connected.some((item) => item.id === current) ? current : (connected[0]?.id ?? ''),
        )
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(
            caught instanceof ApiError ? caught.message : 'No se pudieron cargar los canales.',
          )
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingChannels(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      setTo('')
      setName('')
      setSubject('')
      setContent('')
      setError(null)
      setSubmitting(false)
    }
  }, [open])

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (!channel) {
      setError('Elegí un canal conectado.')
      return
    }
    const trimmedTo = to.trim()
    const trimmedContent = content.trim()
    if (!trimmedTo || !trimmedContent) {
      setError('Completá el destinatario y el mensaje.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const conversation = await createOutboundConversation<Conversation>({
        channel,
        channelId,
        to: trimmedTo,
        content: trimmedContent,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(channel === 'email' && subject.trim() ? { subject: subject.trim() } : {}),
      })
      toast.success('Conversación enviada.')
      onCreated(conversation)
      onClose()
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'No se pudo crear la conversación.',
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal open={open} title="Nueva conversación" onClose={onClose}>
      <p className="muted outbound-hint">
        Telegram y el chat web no se ofrecen: un bot de Telegram no puede escribir primero, y en el
        chat web la conversación la empieza el visitante.
      </p>
      {loadingChannels ? <p className="muted">Cargando canales…</p> : null}
      {!loadingChannels && outboundChannels.length === 0 ? (
        <p className="form-error" role="alert">
          No hay canales listos para escribir primero.{' '}
          <Link to="/configuracion?tab=channels">Abrí Configuración → Canales</Link>.
        </p>
      ) : null}
      {outboundChannels.length > 0 ? (
        <form className="outbound-form" onSubmit={(event) => void handleSubmit(event)}>
          <label className="field">
            <span>Canal</span>
            <select
              className="select"
              value={channelId}
              onChange={(event) => setChannelId(event.target.value)}
              required
            >
              {outboundChannels.map((item) => (
                <option key={item.id} value={item.id}>
                  {CHANNEL_LABEL[item.type]}
                  {item.name ? ` · ${item.name}` : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{channel === 'email' ? 'Email' : 'Número de WhatsApp'}</span>
            <input
              className="input"
              type={channel === 'email' ? 'email' : 'tel'}
              value={to}
              onChange={(event) => setTo(event.target.value)}
              placeholder={channel === 'email' ? 'cliente@empresa.com' : '+54 9 11 1234-5678'}
              required
            />
          </label>
          <label className="field">
            <span>Nombre (opcional)</span>
            <input
              className="input"
              type="text"
              value={name}
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {channel === 'email' ? (
            <label className="field">
              <span>Asunto</span>
              <input
                className="input"
                type="text"
                value={subject}
                maxLength={200}
                onChange={(event) => setSubject(event.target.value)}
              />
            </label>
          ) : null}
          <label className="field">
            <span>Mensaje</span>
            <textarea
              className="input"
              rows={5}
              value={content}
              maxLength={10000}
              onChange={(event) => setContent(event.target.value)}
              required
            />
          </label>
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose} disabled={submitting}>
              Cancelar
            </button>
            <button type="submit" className="btn btn-ink" disabled={submitting}>
              {submitting ? 'Enviando…' : 'Enviar'}
            </button>
          </div>
        </form>
      ) : null}
      {error && outboundChannels.length === 0 ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </Modal>
  )
}
