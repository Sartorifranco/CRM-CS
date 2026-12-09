import type { ReactNode } from 'react'
import { parseISO } from 'date-fns'
import { ChannelIcon, CHANNEL_LABEL } from './ChannelIcon.tsx'
import { ListSkeleton } from './Skeleton.tsx'
import { TagChip } from './TagChip.tsx'
import { contactDisplayName } from '../lib/contactLabel.ts'
import { messagePreview } from '../lib/messageType.ts'
import { type Conversation } from '../pages/InboxPage.tsx'

interface ConversationListProps {
  conversations: Conversation[]
  selectedConversationId: string | null
  onSelect: (conversationId: string) => void
  emptyStateContent: ReactNode | null
  loading?: boolean
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'] as const

function contactLabel(conversation: Conversation): string {
  return contactDisplayName(conversation.contact, conversation.channelType)
}

function needsAttention(conversation: Conversation): boolean {
  return conversation.status === 'needs_human' || conversation.pendingAiReply !== null
}

function stamp(value: string | null): string {
  if (!value) {
    return ''
  }
  const date = parseISO(value)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${date.getDate()} ${MONTHS[date.getMonth()]} · ${hours}:${minutes}`
}

function agentLine(conversation: Conversation): string {
  switch (conversation.status) {
    case 'bot': {
      const name = conversation.agentProfile?.name
      return name ? `Atiende la IA · ${name}` : 'Atiende la IA'
    }
    case 'needs_human':
      return 'Espera a una persona'
    case 'human':
      return 'Atiende tu equipo'
    case 'closed':
      return 'Cerrada'
    default:
      return ''
  }
}

function WaitingIcon() {
  return (
    <span className="mini alert" title="Espera a una persona">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
        <path d="M12 5v9M12 19h.01" />
      </svg>
      <span className="sr-only">Espera a una persona</span>
    </span>
  )
}

function ConversationCard({
  conversation,
  selected,
  onSelect,
}: {
  conversation: Conversation
  selected: boolean
  onSelect: (conversationId: string) => void
}) {
  const label = contactLabel(conversation)
  const when = stamp(conversation.lastMessageAt)
  const tags = conversation.tags ?? []
  const attention = needsAttention(conversation)
  return (
    <button
      type="button"
      className={`conv${selected ? ' sel' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={() => onSelect(conversation.id)}
    >
      <div className="conv-top">
        <ChannelIcon channel={conversation.channelType} />
        <span>
          {when ? `${when} · ` : ''}
          {CHANNEL_LABEL[conversation.channelType]}
          {conversation.channelName ? ` ${conversation.channelName}` : ''}
        </span>
        {attention ? (
          <span className="ic">
            <WaitingIcon />
          </span>
        ) : null}
      </div>
      <div className="conv-name">
        {label}
        {tags.map((tag) => (
          <TagChip key={tag.id} name={tag.name} color={tag.color} />
        ))}
      </div>
      <div className="conv-agent">{agentLine(conversation)}</div>
      <div className="conv-prev">{messagePreview(conversation.lastMessagePreview, conversation.lastMessageType)}</div>
    </button>
  )
}

function Group({
  title,
  conversations,
  selectedConversationId,
  onSelect,
  rest,
}: {
  title: string
  conversations: Conversation[]
  selectedConversationId: string | null
  onSelect: (conversationId: string) => void
  rest?: boolean
}) {
  return (
    <section aria-label={title}>
      <div className="group-h">
        <span className="eyebrow">{title}</span>
        <span className={`n${rest ? ' n-rest' : ''}`}>{conversations.length}</span>
      </div>
      {conversations.map((conversation) => (
        <ConversationCard
          key={conversation.id}
          conversation={conversation}
          selected={conversation.id === selectedConversationId}
          onSelect={onSelect}
        />
      ))}
    </section>
  )
}

export function ConversationList({
  conversations,
  selectedConversationId,
  onSelect,
  emptyStateContent,
  loading = false,
}: ConversationListProps) {
  if (loading) {
    return (
      <div aria-busy="true" aria-label="Conversaciones">
        <span className="sr-only">Cargando conversaciones</span>
        <ListSkeleton rows={5} />
      </div>
    )
  }

  if (conversations.length === 0 && emptyStateContent) {
    return <div className="list-empty">{emptyStateContent}</div>
  }

  const attention = conversations.filter(needsAttention)
  const rest = conversations.filter((conversation) => !needsAttention(conversation))

  return (
    <>
      <Group
        title="Esperan a una persona"
        conversations={attention}
        selectedConversationId={selectedConversationId}
        onSelect={onSelect}
      />
      <Group
        title="Las demás"
        conversations={rest}
        selectedConversationId={selectedConversationId}
        onSelect={onSelect}
        rest
      />
    </>
  )
}
