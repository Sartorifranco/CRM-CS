import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { format, parseISO } from 'date-fns'
import { es } from 'date-fns/locale'
import { Link } from 'react-router-dom'
import { useToast } from '../context/ToastContext.tsx'
import { ChannelIcon } from './ChannelIcon.tsx'
import { DealForm } from './DealForm.tsx'
import { FollowUpTaskForm } from './FollowUpTaskForm.tsx'
import { InitialsAvatar } from './InitialsAvatar.tsx'
import { QuoteEditor, type QuoteEditorTarget } from './QuoteEditor.tsx'
import { TagChip } from './TagChip.tsx'
import {
  ApiError,
  apiFetch,
  assignConversation,
  assignConversationAgentProfile,
  createTag,
  discardPendingAiReply,
  getAgentProfiles,
  getAuditLog,
  getTags,
  updateConversationTags,
  type AgentProfile,
  type AuditLogEntry,
  type Tag,
} from '../lib/api.ts'
import { contactDisplayName } from '../lib/contactLabel.ts'
import { describeEscalationReason } from '../lib/escalationReason.ts'
import { mediaLabel } from '../lib/messageType.ts'
import { type Conversation, type Message } from '../pages/InboxPage.tsx'

const GENERIC_HANDOFF = 'La IA derivó esta conversación a tu equipo.'

interface ChatViewProps {
  conversation: Conversation | null
  messages: Message[]
  /** Devuelve false si no se pudo enviar (el texto se conserva para reintentar). */
  onSendMessage: (conversationId: string, content: string) => Promise<boolean>
  onRetryMessage: (conversationId: string, messageId: string) => Promise<void>
  onReleaseConversation: (conversationId: string) => Promise<void>
  onCloseConversation: (conversationId: string) => Promise<void>
  onConversationChange: (conversation: Conversation) => void
  isSendingMessage: boolean
  isReleasingConversation: boolean
  isClosingConversation: boolean
  contactPanelOpen?: boolean
  onToggleContactPanel?: () => void
  /** En el celular el chat ocupa toda la pantalla: vuelve a la lista. */
  onBack?: () => void
}

interface TeamMember {
  id: string
  name: string
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function escalationReasonFromAudit(entries: AuditLogEntry[]): string | null {
  for (const entry of entries) {
    const metadata = entry.metadata ?? {}
    for (const key of ['reason', 'escalationReason', 'motivo']) {
      const value = textOf(metadata[key])
      if (value) {
        return value
      }
    }
  }
  return null
}

function messageClock(value: string): string {
  const date = parseISO(value)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  return format(date, 'HH:mm')
}

function dayLabel(value: string): string {
  const date = parseISO(value)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  return format(date, "d 'de' MMMM", { locale: es })
}

function dayKey(value: string): string {
  const date = parseISO(value)
  if (Number.isNaN(date.getTime())) {
    return 'sin-fecha'
  }
  return format(date, 'yyyy-MM-dd')
}

function bubbleClass(sender: Message['sender']): string {
  if (sender === 'contact') {
    return 'msg in'
  }
  if (sender === 'human') {
    return 'msg out human'
  }
  return 'msg out'
}

export function ChatView({
  conversation,
  messages,
  onSendMessage,
  onRetryMessage,
  onReleaseConversation,
  onCloseConversation,
  onConversationChange,
  isSendingMessage,
  isReleasingConversation,
  isClosingConversation,
  contactPanelOpen = false,
  onToggleContactPanel,
  onBack,
}: ChatViewProps) {
  const toast = useToast()
  // Un borrador por conversación: cambiar de chat no puede llevarse el texto a otro cliente.
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const conversationId = conversation?.id ?? ''
  const messageContent = drafts[conversationId] ?? ''
  function setMessageContent(text: string) {
    setDrafts((current) => ({ ...current, [conversationId]: text }))
  }
  const [team, setTeam] = useState<TeamMember[]>([])
  const [isAssigning, setIsAssigning] = useState(false)
  const [profiles, setProfiles] = useState<AgentProfile[]>([])
  const [profileError, setProfileError] = useState<string | null>(null)
  const [isAssigningProfile, setIsAssigningProfile] = useState(false)
  const [dealFormOpen, setDealFormOpen] = useState(false)
  const [quoteTarget, setQuoteTarget] = useState<QuoteEditorTarget | null>(null)
  const [taskFormOpen, setTaskFormOpen] = useState(false)
  const [tenantTags, setTenantTags] = useState<Tag[]>([])
  const [creatingTag, setCreatingTag] = useState(false)
  const [newTagName, setNewTagName] = useState('')
  const [newTagColor, setNewTagColor] = useState('#6366f1')
  const [tagError, setTagError] = useState<string | null>(null)
  const [savingTags, setSavingTags] = useState(false)
  const [pendingError, setPendingError] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<'discard' | 'edit' | null>(null)
  const [handoffReason, setHandoffReason] = useState<string | null>(null)
  const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const lastMessageId = messages[messages.length - 1]?.id

  useEffect(() => {
    setDealFormOpen(false)
    setTaskFormOpen(false)
    setCreatingTag(false)
    setNewTagName('')
    setNewTagColor('#6366f1')
    setTagError(null)
    setPendingError(null)
    setHandoffReason(null)
  }, [conversation?.id])

  useEffect(() => {
    let cancelled = false
    getAgentProfiles()
      .then((data) => {
        if (!cancelled) {
          setProfiles(data)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setProfileError(
            caught instanceof ApiError
              ? caught.message
              : 'No se pudieron cargar los asistentes.',
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    getTags()
      .then((data) => {
        if (!cancelled) {
          setTenantTags(data)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setTagError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar las etiquetas.')
        }
      })
    return () => {
      cancelled = true
    }
  }, [conversation?.id])

  useEffect(() => {
    if (!conversation || conversation.status !== 'needs_human' || conversation.escalationReason) {
      setHandoffReason(null)
      return
    }
    let cancelled = false
    getAuditLog({ entityType: 'conversation', entityId: conversation.id, limit: 30 })
      .then((entries) => {
        if (!cancelled) {
          setHandoffReason(escalationReasonFromAudit(entries))
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHandoffReason(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [conversation?.id, conversation?.status, conversation?.escalationReason])

  useEffect(() => {
    let cancelled = false
    apiFetch<TeamMember[]>('/team')
      .then((data) => {
        if (!cancelled) {
          setTeam(data)
        }
      })
      .catch(() => {
        // Sin la lista no se muestra "Asignar a"; el resto del chat sigue andando.
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    messagesEndRef.current?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth' })
    // Solo con un mensaje nuevo: la lista se refresca cada 5 s y no tiene que mover a quien lee arriba.
  }, [conversation?.id, lastMessageId])

  async function sendDraft() {
    if (!conversation || !messageContent.trim() || isSendingMessage) return
    if (await onSendMessage(conversation.id, messageContent)) {
      setMessageContent('')
    }
    inputRef.current?.focus()
  }

  function handleSubmitMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void sendDraft()
  }

  function handleComposerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter envía y Shift+Enter baja de renglón. En pantallas táctiles Enter siempre baja.
    const touch = window.matchMedia('(pointer: coarse)').matches
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !touch) {
      event.preventDefault()
      void sendDraft()
    }
  }

  async function handleAssign(userId: string) {
    if (!conversation || !userId || userId === conversation.assignedUserId) {
      return
    }
    setIsAssigning(true)
    try {
      onConversationChange(await assignConversation<Conversation>(conversation.id, userId))
      toast.success(`Asignada a ${team.find((member) => member.id === userId)?.name ?? 'tu equipo'}.`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo asignar la conversación.')
    } finally {
      setIsAssigning(false)
    }
  }

  async function handleApproveSuggestion() {
    if (!conversation?.pendingAiReply || isSendingMessage) return
    setPendingError(null)
    await onSendMessage(conversation.id, conversation.pendingAiReply.content)
  }

  async function handleDiscardSuggestion() {
    if (!conversation?.pendingAiReply || pendingAction) return
    setPendingError(null)
    setPendingAction('discard')
    try {
      await discardPendingAiReply(conversation.id)
      onConversationChange({ ...conversation, pendingAiReply: null })
    } catch (caught) {
      setPendingError(
        caught instanceof ApiError ? caught.message : 'No se pudo descartar la respuesta.',
      )
    } finally {
      setPendingAction(null)
    }
  }

  async function handleEditSuggestion() {
    if (!conversation?.pendingAiReply || pendingAction) return
    const suggested = conversation.pendingAiReply.content
    setMessageContent(suggested)
    setPendingError(null)
    setPendingAction('edit')
    try {
      await discardPendingAiReply(conversation.id)
      onConversationChange({ ...conversation, pendingAiReply: null })
      inputRef.current?.focus()
    } catch (caught) {
      setPendingError(
        caught instanceof ApiError ? caught.message : 'No se pudo descartar la respuesta.',
      )
    } finally {
      setPendingAction(null)
    }
  }

  async function handleRelease() {
    if (!conversation) return
    await onReleaseConversation(conversation.id)
  }

  async function handleClose() {
    if (!conversation) return
    await onCloseConversation(conversation.id)
  }

  async function handleAssignProfile(agentProfileId: string) {
    if (!conversation || agentProfileId === conversation.agentProfile?.id) {
      return
    }
    setIsAssigningProfile(true)
    setProfileError(null)
    try {
      const updated = await assignConversationAgentProfile<Conversation>(
        conversation.id,
        agentProfileId,
      )
      onConversationChange(updated)
    } catch (caught) {
      setProfileError(
        caught instanceof ApiError ? caught.message : 'No se pudo cambiar el asistente.',
      )
    } finally {
      setIsAssigningProfile(false)
    }
  }

  async function replaceTags(tagIds: string[], successMessage: string) {
    if (!conversation) {
      return
    }
    setSavingTags(true)
    setTagError(null)
    try {
      const updated = await updateConversationTags<Conversation>(conversation.id, tagIds)
      onConversationChange(updated)
      toast.success(successMessage)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudieron actualizar las etiquetas.')
    } finally {
      setSavingTags(false)
    }
  }

  async function handleCreateTag(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!conversation) {
      return
    }
    const name = newTagName.trim()
    if (!name) {
      setTagError('La etiqueta necesita un nombre.')
      return
    }
    setSavingTags(true)
    setTagError(null)
    try {
      const tag = await createTag({ name, color: newTagColor })
      setTenantTags((current) =>
        [...current.filter((item) => item.id !== tag.id), tag].sort((a, b) =>
          a.name.localeCompare(b.name, 'es'),
        ),
      )
      const currentIds = (conversation.tags ?? []).map((item) => item.id)
      const updated = await updateConversationTags<Conversation>(conversation.id, [...currentIds, tag.id])
      onConversationChange(updated)
      setCreatingTag(false)
      setNewTagName('')
      setNewTagColor('#6366f1')
      toast.success(`Etiqueta creada: ${tag.name}`)
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'No se pudo crear la etiqueta.'
      setTagError(message === 'tag_already_exists' ? 'Ya existe una etiqueta con ese nombre.' : message)
    } finally {
      setSavingTags(false)
    }
  }

  if (!conversation) {
    return (
      <div className="chat chat-empty">
        <p className="muted">Elegí una conversación de la lista</p>
      </div>
    )
  }

  const conversationTags = conversation.tags ?? []
  const appliedTagIds = new Set(conversationTags.map((tag) => tag.id))
  const availableTags = tenantTags.filter((tag) => !appliedTagIds.has(tag.id))
  const contactLabel = contactDisplayName(conversation.contact, conversation.channelType)
  const profileName = conversation.agentProfile?.name ?? null
  const escalationKey =
    conversation.status === 'needs_human'
      ? (conversation.escalationReason || handoffReason || '').trim()
      : ''
  const isCupoIa = escalationKey === 'cupo_ia'
  const handoffText =
    conversation.status === 'needs_human'
      ? isCupoIa
        ? null
        : describeEscalationReason(escalationKey) ?? GENERIC_HANDOFF
      : null
  const assignedName = team.find((member) => member.id === conversation.assignedUserId)?.name
  const statusLine = {
    bot: profileName ? `Atiende la IA · ${profileName}` : 'Atiende la IA',
    needs_human: 'Espera a una persona',
    human: assignedName ? `Atiende ${assignedName}` : 'Atiende tu equipo',
    closed: 'Cerrada',
  }[conversation.status]
  const canRelease = conversation.status === 'human' || conversation.status === 'needs_human'
  const rows: ReactNode[] = []
  let lastDay = ''
  for (const message of messages) {
    const key = dayKey(message.createdAt)
    if (key !== lastDay) {
      lastDay = key
      const label = dayLabel(message.createdAt)
      if (label) {
        rows.push(
          <div key={`day-${key}`} className="day">
            — {label} —
          </div>,
        )
      }
    }
    const who =
      message.sender === 'contact' ? null : message.sender === 'human' ? 'Equipo' : profileName ? `IA · ${profileName}` : 'IA'
    const showDelivery =
      message.direction === 'out' && message.sender === 'human' && message.deliveryStatus
    rows.push(
      <div key={message.id} className={bubbleClass(message.sender)}>
        {who ? <span className="who">{who}</span> : null}
        {mediaLabel(message.contentType) ? (
          <span className="msg-media">
            {mediaLabel(message.contentType)}
            {message.direction === 'in' ? <small>Abrilo en el teléfono para verlo</small> : null}
          </span>
        ) : null}
        {message.content}
        <time dateTime={message.createdAt}>{messageClock(message.createdAt)}</time>
        {showDelivery && message.deliveryStatus === 'pending' ? (
          <span className="msg-delivery pending">Enviando…</span>
        ) : null}
        {showDelivery && message.deliveryStatus === 'sent' ? (
          <span className="msg-delivery sent" aria-label="Enviado">
            ✓
          </span>
        ) : null}
        {showDelivery && message.deliveryStatus === 'failed' ? (
          <span className="msg-delivery failed">
            No se envió: {message.deliveryError || 'error desconocido'}
            {conversation.channelType === 'whatsapp' || conversation.channelType === 'email' ? (
            <button
              type="button"
              className="msg-retry"
              disabled={retryingMessageId === message.id}
              onClick={() => {
                void (async () => {
                  setRetryingMessageId(message.id)
                  try {
                    await onRetryMessage(conversation.id, message.id)
                  } finally {
                    setRetryingMessageId(null)
                  }
                })()
              }}
            >
              {retryingMessageId === message.id ? 'Reintentando…' : 'Reintentar'}
            </button>
            ) : null}
          </span>
        ) : null}
      </div>,
    )
  }

  return (
    <div className="chat">
      <header className="chat-head">
        {onBack ? (
          <button type="button" className="chat-back" onClick={onBack} aria-label="Volver a la lista">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M15 5l-7 7 7 7" />
            </svg>
          </button>
        ) : null}
        <div className="av-wrap">
          <InitialsAvatar name={contactLabel} seed={conversation.contact.id || contactLabel} size="lg" />
          <ChannelIcon channel={conversation.channelType} />
        </div>
        <div className="chat-title">
          <h2 className="h2">{contactLabel}</h2>
          <div className="chat-sub">
            <span>
              {statusLine}
              {conversation.channelName ? ` · ${conversation.channelName}` : ''}
            </span>
          {conversationTags.map((tag) => (
            <TagChip
              key={tag.id}
              name={tag.name}
              color={tag.color}
              onRemove={
                savingTags
                  ? undefined
                  : () => {
                      void replaceTags(
                        conversationTags.filter((item) => item.id !== tag.id).map((item) => item.id),
                        `Etiqueta quitada: ${tag.name}`,
                      )
                    }
              }
            />
          ))}
          </div>
        </div>
        <div className="act">
          {onToggleContactPanel ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-pressed={contactPanelOpen}
              onClick={onToggleContactPanel}
            >
              Ficha
            </button>
          ) : null}
          <details className="chat-more">
            <summary className="btn btn-ghost btn-sm">Más</summary>
            <div className="chat-more-panel">
              {team.length > 1 && conversation.status !== 'closed' ? (
                <label htmlFor="conversation-assignee">
                  Asignar a
                  <select
                    id="conversation-assignee"
                    value={conversation.assignedUserId ?? ''}
                    onChange={(event) => void handleAssign(event.target.value)}
                    disabled={isAssigning}
                  >
                    {conversation.assignedUserId ? null : <option value="">Nadie todavía</option>}
                    {team.map((member) => (
                      <option key={member.id} value={member.id}>
                        {member.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <label htmlFor="conversation-agent-profile">
                Asistente de IA
                <select
                  id="conversation-agent-profile"
                  value={conversation.agentProfile?.id ?? ''}
                  onChange={(event) => {
                    void handleAssignProfile(event.target.value)
                  }}
                  disabled={isAssigningProfile || profiles.length === 0}
                >
                  {conversation.agentProfile ? null : <option value="">Ninguno</option>}
                  {profiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
              </label>
              <label htmlFor="conversation-tag">
                Etiqueta
                <select
                  id="conversation-tag"
                  value=""
                  disabled={savingTags}
                  onChange={(event) => {
                    const value = event.target.value
                    if (value === '__new__') {
                      setCreatingTag(true)
                      setTagError(null)
                      return
                    }
                    if (value) {
                      void replaceTags(
                        [...conversationTags.map((tag) => tag.id), value],
                        'Etiqueta agregada.',
                      )
                    }
                  }}
                >
                  <option value="">Agregar etiqueta</option>
                  {availableTags.map((tag) => (
                    <option key={tag.id} value={tag.id}>
                      {tag.name}
                    </option>
                  ))}
                  <option value="__new__">Crear etiqueta nueva</option>
                </select>
              </label>
              {creatingTag ? (
                <form className="pipeline-form" onSubmit={(event) => void handleCreateTag(event)}>
                  <label>
                    Nombre
                    <input
                      className="input"
                      type="text"
                      value={newTagName}
                      maxLength={40}
                      onChange={(event) => setNewTagName(event.target.value)}
                      required
                    />
                  </label>
                  <label>
                    Color
                    <input
                      className="input"
                      type="color"
                      value={newTagColor}
                      onChange={(event) => setNewTagColor(event.target.value)}
                    />
                  </label>
                  <div className="pipeline-form-actions">
                    <button className="btn btn-ink btn-sm" type="submit" disabled={savingTags}>
                      {savingTags ? 'Guardando…' : 'Crear etiqueta'}
                    </button>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={() => setCreatingTag(false)}
                      disabled={savingTags}
                    >
                      Cancelar
                    </button>
                  </div>
                </form>
              ) : null}
              {tagError ? (
                <p className="form-error" role="alert">
                  {tagError}
                </p>
              ) : null}
              {profileError ? (
                <p className="form-error" role="alert">
                  {profileError}
                </p>
              ) : null}
              <div className="chat-more-actions">
                <button
                  type="button"
                  className="btn btn-ink btn-sm"
                  onClick={() =>
                    setQuoteTarget({
                      contactId: conversation.contact.id,
                      contactName: contactLabel,
                      conversationId: conversation.id,
                    })
                  }
                >
                  Armar presupuesto
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setDealFormOpen((open) => !open)
                    setTaskFormOpen(false)
                  }}
                >
                  {dealFormOpen ? 'Ocultar oportunidad' : 'Crear oportunidad'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setTaskFormOpen((open) => !open)
                    setDealFormOpen(false)
                  }}
                >
                  {taskFormOpen ? 'Ocultar tarea' : 'Agregar tarea'}
                </button>
              </div>
            </div>
          </details>
          {canRelease ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void handleRelease()}
              disabled={isReleasingConversation}
            >
              {isReleasingConversation ? 'Devolviendo…' : 'Devolver a la IA'}
            </button>
          ) : null}
          {conversation.status !== 'closed' ? (
            <button
              type="button"
              className="btn btn-ink btn-sm"
              onClick={() => void handleClose()}
              disabled={isClosingConversation}
            >
              {isClosingConversation ? 'Cerrando…' : 'Cerrar'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void handleRelease()}
              disabled={isReleasingConversation}
            >
              {isReleasingConversation ? 'Reabriendo…' : 'Reabrir'}
            </button>
          )}
        </div>
      </header>
      {taskFormOpen ? (
        <div className="chat-extra">
          <FollowUpTaskForm
            conversationId={conversation.id}
            defaultTitle={`Seguimiento: ${contactLabel}`}
            submitLabel="Agregar tarea de seguimiento"
            onCreated={() => {
              setTaskFormOpen(false)
            }}
            onCancel={() => setTaskFormOpen(false)}
          />
        </div>
      ) : null}
      {dealFormOpen ? (
        <div className="chat-extra">
          <DealForm
            contacts={[]}
            lockedContact={{
              id: conversation.contact.id,
              name: conversation.contact.name ?? '',
              externalId: conversation.contact.externalId,
              channelType: conversation.channelType,
            }}
            conversationId={conversation.id}
            onCreated={() => {
              setDealFormOpen(false)
            }}
            onCancel={() => setDealFormOpen(false)}
          />
        </div>
      ) : null}
      <div className="chat-body">
        {isCupoIa || handoffText ? (
          <div className="banner" role="status">
            <span aria-hidden="true">ⓘ</span>
            <div>
              {isCupoIa ? (
                <>
                  Sin cupo de IA este mes.{' '}
                  <Link to="/configuracion?tab=billing">Facturación</Link>
                </>
              ) : (
                handoffText
              )}
            </div>
          </div>
        ) : null}
        {rows}
        <div ref={messagesEndRef} />
      </div>
      {conversation.pendingAiReply ? (
        <section className="suggest" aria-label="Respuesta sugerida por la IA">
          <b>La IA sugiere esta respuesta</b> — revisala antes de enviar
          <br />
          <span className="muted">“{conversation.pendingAiReply.content}”</span>
          {pendingError ? (
            <p className="form-error" role="alert">
              {pendingError}
            </p>
          ) : null}
          <div className="row">
            <button
              type="button"
              className="btn btn-ink btn-sm"
              onClick={() => void handleApproveSuggestion()}
              disabled={isSendingMessage || pendingAction !== null}
            >
              {isSendingMessage ? 'Enviando…' : 'Aprobar y enviar'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void handleEditSuggestion()}
              disabled={isSendingMessage || pendingAction !== null}
            >
              {pendingAction === 'edit' ? 'Preparando…' : 'Editar'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void handleDiscardSuggestion()}
              disabled={isSendingMessage || pendingAction !== null}
            >
              {pendingAction === 'discard' ? 'Descartando…' : 'Descartar'}
            </button>
          </div>
        </section>
      ) : null}
      <form className="composer" onSubmit={handleSubmitMessage}>
        <div className="control">
          <textarea
            ref={inputRef}
            rows={1}
            placeholder="Escribí tu respuesta…"
            value={messageContent}
            onChange={(event) => setMessageContent(event.target.value)}
            onKeyDown={handleComposerKey}
            readOnly={isSendingMessage}
            aria-label="Respuesta"
          />
        </div>
        <button className="btn btn-ink" type="submit" disabled={isSendingMessage || !messageContent.trim()}>
          {isSendingMessage ? (
            'Enviando…'
          ) : (
            <>
              Enviar <span className="arrow">↗</span>
            </>
          )}
        </button>
      </form>
      <QuoteEditor
        target={quoteTarget}
        onClose={() => setQuoteTarget(null)}
        sendToChat={(conversationId, text) => onSendMessage(conversationId, text)}
      />
    </div>
  )
}
