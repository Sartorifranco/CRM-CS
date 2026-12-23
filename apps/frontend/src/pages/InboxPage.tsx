import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ChatView } from '../components/ChatView.tsx'
import { ContactCard } from '../components/ContactCard.tsx'
import { ConversationList } from '../components/ConversationList.tsx'
import { NewConversationModal } from '../components/NewConversationModal.tsx'
import {
  ApiError,
  apiFetch,
  getAgentProfiles,
  getChannels,
  getTags,
  type AgentProfile,
  type Channel,
  type ContactListItem,
  type Tag,
} from '../lib/api.ts'
import { messagePreview } from '../lib/messageType.ts'

const CONTACT_PANEL_KEY = 'kora.inbox.contactPanel'

function readContactPanelOpen(): boolean {
  try {
    const stored = localStorage.getItem(CONTACT_PANEL_KEY)
    if (stored === '1') return true
    if (stored === '0') return false
  } catch {
    // localStorage puede fallar en modo privado.
  }
  try {
    return window.matchMedia('(min-width: 1200px)').matches
  } catch {
    return true
  }
}

function writeContactPanelOpen(open: boolean) {
  try {
    localStorage.setItem(CONTACT_PANEL_KEY, open ? '1' : '0')
  } catch {
    // Ignorar fallos de almacenamiento.
  }
}

export interface Contact {
  id: string
  name: string | null
  externalId: string
}

export interface ConversationAgentProfile {
  id: string
  name: string
  role: 'customer_service' | 'post_sale' | 'sales_prospecting' | 'custom'
}

export interface PendingAiReply {
  id: string
  content: string
  createdAt: string
}

export interface Conversation {
  id: string
  status: 'bot' | 'needs_human' | 'human' | 'closed'
  channelType: 'whatsapp' | 'email' | 'webchat' | 'telegram' | 'mercadolibre'
  /** Número o cuenta por donde entró ("Ventas"); vacío si no tiene nombre. */
  channelName?: string
  contact: Contact
  assignedUserId: string | null
  lastMessageAt: string | null
  lastMessagePreview: string | null
  lastMessageType?: string | null
  lastMessageDirection?: 'in' | 'out' | null
  escalationReason: string | null
  escalatedAt: string | null
  agentProfile: ConversationAgentProfile | null
  tags: Tag[]
  pendingAiReply: PendingAiReply | null
}

export interface Message {
  id: string
  direction: 'in' | 'out'
  sender: 'bot' | 'human' | 'contact'
  content: string
  contentType?: string
  createdAt: string
  deliveryStatus?: 'pending' | 'sent' | 'failed' | null
  deliveryError?: string | null
}

const POLLING_INTERVAL = 5000

type FilterMode = 'all' | 'needs_human' | 'mine' | 'bot' | 'closed'
type ChannelFilter = 'all' | Conversation['channelType']
type QuickView = 'open' | 'mine' | 'closed'

const CHANNEL_FILTERS: { id: Exclude<ChannelFilter, 'all'>; label: string }[] = [
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'email', label: 'Email' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'webchat', label: 'Chat web' },
  { id: 'mercadolibre', label: 'Mercado Libre' },
]

const STATUS_LABEL: Record<Conversation['status'], string> = {
  bot: 'Con IA',
  needs_human: 'Espera a una persona',
  human: 'Con una persona',
  closed: 'Cerrada',
}

// Las planillas evalúan como fórmula la celda que arranca con estos caracteres aunque tenga
// espacios o tabulaciones delante, y también si estaba entre comillas en el CSV.
const SPREADSHEET_FORMULA_START = /^\s*[=+\-@＝＋－＠]|^[\t\r]/

function csvCell(value: string): string {
  const text = SPREADSHEET_FORMULA_START.test(value) ? `'${value}` : value
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

function exportConversations(rows: Conversation[]) {
  const header = ['Contacto', 'Identificador', 'Canal', 'Estado', 'Asistente', 'Etiquetas', 'Último mensaje']
  const lines = rows.map((conversation) =>
    [
      conversation.contact.name ?? '',
      conversation.channelType === 'webchat'
        ? 'Visitante del chat web'
        : conversation.contact.externalId,
      conversation.channelType,
      STATUS_LABEL[conversation.status],
      conversation.agentProfile?.name ?? '',
      (conversation.tags ?? []).map((tag) => tag.name).join(' | '),
      messagePreview(conversation.lastMessagePreview, conversation.lastMessageType),
    ]
      .map(csvCell)
      .join(','),
  )
  const blob = new Blob([`\uFEFF${[header.join(','), ...lines].join('\n')}`], {
    type: 'text/csv;charset=utf-8',
  })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'conversaciones.csv'
  link.click()
  URL.revokeObjectURL(url)
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </svg>
  )
}

const QUICK_VIEWS: { id: QuickView; label: string; mode: FilterMode }[] = [
  { id: 'open', label: 'Abiertas', mode: 'all' },
  { id: 'mine', label: 'Mías', mode: 'mine' },
  { id: 'closed', label: 'Cerradas', mode: 'closed' },
]

export function InboxPage() {
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [channels, setChannels] = useState<Channel[]>([])
  const [profiles, setProfiles] = useState<AgentProfile[]>([])
  const [tenantTags, setTenantTags] = useState<Tag[]>([])
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [error, setError] = useState<string | null>(null)
  const [isSendingMessage, setIsSendingMessage] = useState(false)
  const [isReleasingConversation, setIsReleasingConversation] = useState(false)
  const [isClosingConversation, setIsClosingConversation] = useState(false)
  const [filterMode, setFilterMode] = useState<FilterMode>('all')
  const [channelFilter, setChannelFilter] = useState<ChannelFilter>('all')
  const [agentFilter, setAgentFilter] = useState('all')
  const [tagFilter, setTagFilter] = useState('all')
  const [searchParams] = useSearchParams()
  const requestedSearch = searchParams.get('q') ?? ''
  const [searchTerm, setSearchTerm] = useState(requestedSearch)
  const [listLoading, setListLoading] = useState(true)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [showNewConversation, setShowNewConversation] = useState(false)
  const [contactPanelOpen, setContactPanelOpen] = useState(readContactPanelOpen)
  const requestedConversationId = searchParams.get('conversation')
  const appliedRequest = useRef<string | null>(null)
  const openConversationId = useRef<string | null>(null)
  openConversationId.current = selectedConversationId

  function toggleContactPanel() {
    setContactPanelOpen((current) => {
      const next = !current
      writeContactPanelOpen(next)
      return next
    })
  }

  function handleContactChanged(updated: ContactListItem) {
    setConversations((current) =>
      current.map((conversation) =>
        conversation.contact.id === updated.id
          ? {
              ...conversation,
              contact: {
                ...conversation.contact,
                name: updated.name,
              },
            }
          : conversation,
      ),
    )
  }

  useEffect(() => {
    setSearchTerm(requestedSearch)
  }, [requestedSearch])

  const fetchConversations = useCallback(async (currentFilterMode: FilterMode) => {
    try {
      const params = new URLSearchParams()
      if (currentFilterMode === 'mine') {
        params.set('assignedToMe', 'true')
      } else if (currentFilterMode !== 'all') {
        params.set('status', currentFilterMode)
      }
      const query = params.toString()
      const data = await apiFetch<Conversation[]>(`/conversations${query ? `?${query}` : ''}`)
      setConversations(data)
      setError(null)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Error al cargar conversaciones.')
      console.error('Error fetching conversations:', caught)
    } finally {
      setListLoading(false)
    }
  }, [])

  const fetchChannels = useCallback(async () => {
    try {
      const data = await getChannels()
      setChannels(data)
    } catch (caught) {
      console.error('Error fetching channels:', caught)
    }
  }, [])

  const fetchMessages = useCallback(async (conversationId: string) => {
    try {
      const data = await apiFetch<Message[]>(`/conversations/${conversationId}/messages`)
      // Si ya se abrió otro chat, esta respuesta llegó tarde.
      if (openConversationId.current === conversationId) {
        setMessages(data)
      }
      setError(null)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Error al cargar mensajes.')
      console.error('Error fetching messages:', caught)
    }
  }, [])

  useEffect(() => {
    const loadData = async () => {
      await fetchConversations(filterMode)
      await fetchChannels()
    }

    void loadData()
    const interval = setInterval(() => {
      void loadData()
    }, POLLING_INTERVAL)
    return () => clearInterval(interval)
  }, [fetchConversations, fetchChannels, filterMode])

  useEffect(() => {
    let cancelled = false
    getAgentProfiles()
      .then((data) => {
        if (!cancelled) {
          setProfiles(data)
        }
      })
      .catch((caught: unknown) => {
        console.error('Error fetching agent profiles:', caught)
      })
    getTags()
      .then((data) => {
        if (!cancelled) {
          setTenantTags(data)
        }
      })
      .catch((caught: unknown) => {
        console.error('Error fetching tags:', caught)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!requestedConversationId || appliedRequest.current === requestedConversationId) {
      return
    }
    const match = conversations.find((conversation) => conversation.id === requestedConversationId)
    if (!match) {
      return
    }
    appliedRequest.current = requestedConversationId
    setFilterMode(match.status === 'closed' ? 'closed' : 'all')
    setChannelFilter('all')
    setAgentFilter('all')
    setTagFilter('all')
    setSelectedConversationId(requestedConversationId)
  }, [requestedConversationId, conversations])

  useEffect(() => {
    if (selectedConversationId) {
      void fetchMessages(selectedConversationId)
      const interval = setInterval(() => {
        void fetchMessages(selectedConversationId)
      }, POLLING_INTERVAL)
      return () => clearInterval(interval)
    }
    setMessages([])
    return () => {}
  }, [selectedConversationId, fetchMessages])

  const normalizedSearchTerm = searchTerm.trim().toLowerCase()
  const connectedChannelTypes = new Set(
    channels.filter((channel) => channel.status === 'connected').map((channel) => channel.type),
  )
  const channelOptions: { id: ChannelFilter; label: string }[] = [
    { id: 'all', label: 'Todos' },
    ...CHANNEL_FILTERS.filter((option) => connectedChannelTypes.has(option.id)),
  ]
  const activeChannelFilter = channelOptions.some((option) => option.id === channelFilter)
    ? channelFilter
    : 'all'

  const agentOptions = new Map<string, string>()
  for (const profile of profiles) {
    agentOptions.set(profile.id, profile.name)
  }
  for (const conversation of conversations) {
    if (conversation.agentProfile) {
      agentOptions.set(conversation.agentProfile.id, conversation.agentProfile.name)
    }
  }
  const agents = [...agentOptions.entries()].sort((left, right) => left[1].localeCompare(right[1], 'es'))
  const activeAgentFilter = agentFilter === 'all' || agentOptions.has(agentFilter) ? agentFilter : 'all'

  const tagOptions = new Map<string, string>()
  for (const tag of tenantTags) {
    tagOptions.set(tag.id, tag.name)
  }
  for (const conversation of conversations) {
    for (const tag of conversation.tags ?? []) {
      tagOptions.set(tag.id, tag.name)
    }
  }
  const tags = [...tagOptions.entries()].sort((left, right) => left[1].localeCompare(right[1], 'es'))
  const activeTagFilter = tagFilter === 'all' || tagOptions.has(tagFilter) ? tagFilter : 'all'

  const visibleConversations = conversations.filter((conversation) => {
    if (filterMode === 'all' && conversation.status === 'closed') {
      return false
    }
    if (activeChannelFilter !== 'all' && conversation.channelType !== activeChannelFilter) {
      return false
    }
    if (activeAgentFilter !== 'all' && conversation.agentProfile?.id !== activeAgentFilter) {
      return false
    }
    if (activeTagFilter !== 'all' && !(conversation.tags ?? []).some((tag) => tag.id === activeTagFilter)) {
      return false
    }
    if (!normalizedSearchTerm) {
      return true
    }
    const haystack = `${conversation.contact.name ?? ''} ${conversation.contact.externalId ?? ''} ${conversation.lastMessagePreview ?? ''}`.toLowerCase()
    return haystack.includes(normalizedSearchTerm)
  })

  const hasConnectedChannels = channels.some((channel) => channel.status === 'connected')
  const selectedConversation =
    conversations.find((conversation) => conversation.id === selectedConversationId) ?? null
  const hasAnyConversation = conversations.length > 0
  const hasVisibleConversations = visibleConversations.length > 0
  const quickView: QuickView = filterMode === 'mine' ? 'mine' : filterMode === 'closed' ? 'closed' : 'open'

  let emptyStateContent: ReactNode | null = null
  if (!hasConnectedChannels) {
    emptyStateContent = (
      <div className="empty-state-message">
        <p className="muted">
          Todavía no conectaste ningún canal. Conectá WhatsApp, Email o Telegram para empezar a
          recibir conversaciones.
        </p>
        <Link to="/configuracion" className="btn btn-ghost">
          Ir a Configuración
        </Link>
      </div>
    )
  } else if (!hasAnyConversation) {
    emptyStateContent = (
      <div className="empty-state-message">
        <p className="muted">
          Todavía no llegaron conversaciones. En cuanto un cliente te escriba por WhatsApp, Email o
          Telegram, va a aparecer acá.
        </p>
      </div>
    )
  } else if (!hasVisibleConversations) {
    emptyStateContent = (
      <div className="empty-state-message">
        <p className="muted">No hay conversaciones que coincidan con este filtro o búsqueda.</p>
      </div>
    )
  }

  const handleConversationSelect = useCallback((conversationId: string) => {
    // Sin vaciar, se veían un instante los mensajes del chat anterior bajo el nombre del nuevo.
    setMessages([])
    setSelectedConversationId(conversationId)
  }, [])

  const handleSendMessage = useCallback(
    async (conversationId: string, content: string) => {
      setIsSendingMessage(true)
      setError(null)
      try {
        await apiFetch<Message>(`/conversations/${conversationId}/messages`, {
          method: 'POST',
          body: JSON.stringify({ content }),
        })
        await fetchMessages(conversationId)
        await fetchConversations(filterMode)
        return true
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo enviar el mensaje.')
        console.error('Error sending message:', caught)
        return false
      } finally {
        setIsSendingMessage(false)
      }
    },
    [fetchMessages, fetchConversations, filterMode],
  )

  const handleRetryMessage = useCallback(
    async (conversationId: string, messageId: string) => {
      setError(null)
      try {
        await apiFetch<Message>(`/conversations/${conversationId}/messages/${messageId}/retry`, {
          method: 'POST',
        })
        await fetchMessages(conversationId)
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'Error al reintentar el envío.')
        console.error('Error retrying message:', caught)
      }
    },
    [fetchMessages],
  )

  const handleReleaseConversation = useCallback(
    async (conversationId: string) => {
      setIsReleasingConversation(true)
      setError(null)
      try {
        await apiFetch<void>(`/conversations/${conversationId}/release`, {
          method: 'POST',
        })
        await fetchConversations(filterMode)
        await fetchMessages(conversationId)
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'Error al liberar conversación.')
        console.error('Error releasing conversation:', caught)
      } finally {
        setIsReleasingConversation(false)
      }
    },
    [fetchConversations, fetchMessages, filterMode],
  )

  const handleCloseConversation = useCallback(
    async (conversationId: string) => {
      setIsClosingConversation(true)
      setError(null)
      try {
        await apiFetch<void>(`/conversations/${conversationId}/close`, {
          method: 'POST',
        })
        await fetchConversations(filterMode)
        await fetchMessages(conversationId)
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'Error al cerrar la conversación.')
        console.error('Error closing conversation:', caught)
      } finally {
        setIsClosingConversation(false)
      }
    },
    [fetchConversations, fetchMessages, filterMode],
  )

  return (
    <div className="inbox-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Operación diaria</p>
          <h1 className="h1">Conversaciones</h1>
        </div>
        <div className="inbox-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => exportConversations(visibleConversations)}
          >
            Exportar
          </button>
          <button
            type="button"
            className="btn btn-ink btn-sm"
            onClick={() => setShowNewConversation(true)}
          >
            Nueva conversación
          </button>
        </div>
      </div>

      <NewConversationModal
        open={showNewConversation}
        onClose={() => setShowNewConversation(false)}
        onCreated={(conversation) => {
          setConversations((current) => [
            conversation,
            ...current.filter((item) => item.id !== conversation.id),
          ])
          setMessages([])
          setSelectedConversationId(conversation.id)
          setFilterMode('all')
        }}
      />

      <div className={`filters${filtersOpen ? ' filters-open' : ''}`}>
        <label className="field filters-search">
          <span>Buscar</span>
          <div className="control">
            <SearchIcon />
            <input
              type="search"
              placeholder="Nombre, teléfono o último mensaje"
              value={searchTerm}
              onChange={(event) => setSearchTerm(event.target.value)}
            />
          </div>
        </label>
        <div className="filters-toggle-wrap">
          <button
            type="button"
            className={`btn btn-ghost btn-sm filters-toggle${filtersOpen ? ' on' : ''}`}
            aria-expanded={filtersOpen}
            aria-controls="inbox-extra-filters"
            onClick={() => setFiltersOpen((open) => !open)}
          >
            Filtros
          </button>
        </div>
        <div id="inbox-extra-filters" className="filters-extra">
          <label className="field">
            <span>Asistente</span>
            <div className="control select">
              <select
                value={activeAgentFilter}
                onChange={(event) => setAgentFilter(event.target.value)}
              >
                <option value="all">Todos los asistentes</option>
                {agents.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          </label>
          <label className="field">
            <span>Canal</span>
            <div className="control select">
              <select
                value={activeChannelFilter}
                onChange={(event) => setChannelFilter(event.target.value as ChannelFilter)}
              >
                {channelOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.id === 'all' ? 'Todos' : option.label}
                  </option>
                ))}
              </select>
            </div>
          </label>
          <label className="field">
            <span>Etiquetas</span>
            <div className="control select">
              <select value={activeTagFilter} onChange={(event) => setTagFilter(event.target.value)}>
                <option value="all">Todas las etiquetas</option>
                {tags.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          </label>
        </div>
      </div>

      <div className="quick" role="group" aria-label="Vista rápida">
        {QUICK_VIEWS.map((view) => (
          <button
            key={view.id}
            type="button"
            className={`qbtn${quickView === view.id ? ' on' : ''}`}
            aria-pressed={quickView === view.id}
            onClick={() => setFilterMode(view.mode)}
          >
            {view.label}
          </button>
        ))}
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <div
        className={`inbox${contactPanelOpen ? ' inbox-panel-open' : ''}${
          selectedConversation ? ' inbox-chat-open' : ''
        }`}
      >
        <div className="list">
          <ConversationList
            conversations={visibleConversations}
            selectedConversationId={selectedConversationId}
            onSelect={handleConversationSelect}
            emptyStateContent={emptyStateContent}
            loading={listLoading}
          />
        </div>
        <ChatView
          conversation={selectedConversation}
          messages={messages}
          onSendMessage={handleSendMessage}
          onRetryMessage={handleRetryMessage}
          onReleaseConversation={handleReleaseConversation}
          onCloseConversation={handleCloseConversation}
          onConversationChange={(updated) => {
            setConversations((current) =>
              current.map((conversation) => (conversation.id === updated.id ? updated : conversation)),
            )
          }}
          isSendingMessage={isSendingMessage}
          isReleasingConversation={isReleasingConversation}
          isClosingConversation={isClosingConversation}
          contactPanelOpen={contactPanelOpen}
          onToggleContactPanel={toggleContactPanel}
          onBack={() => setSelectedConversationId(null)}
        />
        {contactPanelOpen ? (
          <>
            <button
              type="button"
              className="inbox-contact-overlay"
              aria-label="Cerrar ficha del contacto"
              onClick={toggleContactPanel}
            />
            <aside className="inbox-contact-panel" aria-label="Ficha del contacto">
              {selectedConversation?.contact.id ? (
                <ContactCard
                  key={selectedConversation.contact.id}
                  contactId={selectedConversation.contact.id}
                  variant="panel"
                  onChanged={handleContactChanged}
                />
              ) : (
                <p className="muted">Elegí una conversación para ver el contacto.</p>
              )}
            </aside>
          </>
        ) : null}
      </div>
    </div>
  )
}
