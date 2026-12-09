import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react'
import { useAuth } from '../context/AuthContext.tsx'
import { markSimulationTried } from '../lib/setupFlags.ts'
import { describeEscalationReason } from '../lib/escalationReason.ts'
import {
  ApiError,
  simulateAgentProfile,
  type SimulatedMessage,
} from '../lib/api.ts'

interface SimulateAgentChatProps {
  profileId: string
  /** Mensajes de ejemplo clickeables cuando el chat está vacío. Default: los 3 de hoy. */
  suggestions?: readonly string[]
  /** Se llama la primera vez que llega una respuesta (de la IA o una derivación). */
  onFirstReply?: () => void
  /** Para enfocar el input al montar. Default true. */
  autoFocus?: boolean
  /** Ref del input, para que un contenedor (ej. un modal) maneje el foco. */
  inputRef?: RefObject<HTMLInputElement | null>
}

type DisplayItem =
  | { id: string; kind: 'message'; sender: 'contact' | 'bot'; content: string; note?: string }
  | { id: string; kind: 'escalate'; reason: string }

export const DEFAULT_SIMULATION_SUGGESTIONS = [
  'Hola, ¿qué horarios tienen?',
  '¿Cómo puedo pagar?',
  'Quiero hacer un reclamo.',
] as const

let nextItemId = 0

function itemId(): string {
  nextItemId += 1
  return `sim-${nextItemId}`
}

/** Motivo legible para la nota de la simulación (evita duplicar "La IA lo pasó…" en derivado_ia). */
function simulationHandoffReason(reason: string): string {
  if (reason.startsWith('derivado_ia:')) {
    const motivo = reason.slice('derivado_ia:'.length).trim()
    return motivo || describeEscalationReason(reason) || reason
  }
  return describeEscalationReason(reason) ?? reason
}

export function SimulateAgentChat({
  profileId,
  suggestions = DEFAULT_SIMULATION_SUGGESTIONS,
  onFirstReply,
  autoFocus = true,
  inputRef: externalInputRef,
}: SimulateAgentChatProps) {
  const { userId } = useAuth()
  const ownInputRef = useRef<HTMLInputElement>(null)
  const inputRef = externalInputRef ?? ownInputRef
  const listEndRef = useRef<HTMLDivElement>(null)
  const [transcript, setTranscript] = useState<SimulatedMessage[]>([])
  const [items, setItems] = useState<DisplayItem[]>([])
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isSending, setIsSending] = useState(false)
  const [firstReplySent, setFirstReplySent] = useState(false)

  useEffect(() => {
    if (userId) {
      markSimulationTried(userId)
    }
  }, [userId])

  useEffect(() => {
    if (autoFocus) {
      inputRef.current?.focus()
    }
  }, [autoFocus])

  useEffect(() => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    listEndRef.current?.scrollIntoView({
      block: 'nearest',
      behavior: reduceMotion ? 'auto' : 'smooth',
    })
  }, [items, isSending])

  async function sendMessage(text: string) {
    const trimmed = text.trim()
    if (!trimmed || isSending) {
      return
    }

    const nextTranscript: SimulatedMessage[] = [
      ...transcript,
      { sender: 'contact', content: trimmed },
    ]
    setTranscript(nextTranscript)
    setItems((current) => [
      ...current,
      { id: itemId(), kind: 'message', sender: 'contact', content: trimmed },
    ])
    setDraft('')
    setError(null)
    setIsSending(true)

    try {
      const result = await simulateAgentProfile(profileId, nextTranscript)
      if ('escalate' in result) {
        const handoff = result.handoffMessage?.trim()
        const noteReason = simulationHandoffReason(result.reason)
        if (handoff) {
          setItems((current) => [
            ...current,
            { id: itemId(), kind: 'message', sender: 'bot', content: handoff },
            { id: itemId(), kind: 'escalate', reason: noteReason },
          ])
        } else {
          setItems((current) => [
            ...current,
            { id: itemId(), kind: 'escalate', reason: noteReason },
          ])
        }
        if (!firstReplySent) {
          onFirstReply?.()
          setFirstReplySent(true)
        }
        return
      }
      const note =
        'requiresApproval' in result
          ? '(quedaría pendiente de aprobación de tu equipo en producción)'
          : undefined
      setTranscript((current) => [...current, { sender: 'bot', content: result.reply }])
      setItems((current) => [
        ...current,
        { id: itemId(), kind: 'message', sender: 'bot', content: result.reply, note },
      ])
      if (!firstReplySent) {
        onFirstReply?.()
        setFirstReplySent(true)
      }
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.status === 403
            ? 'Solo un administrador puede probar un asistente.'
            : caught.message || 'No pudimos generar la respuesta ahora. Probá de nuevo en un rato.'
          : 'No pudimos generar la respuesta ahora. Probá de nuevo en un rato.',
      )
    } finally {
      setIsSending(false)
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    await sendMessage(draft)
  }

  return (
    <>
      <div className="simulate-banner">
        <span className="badge badge-warning">
          Escribí como si fueras un cliente. Nada de esto se manda de verdad.
        </span>
      </div>

      <div className="message-list" aria-live="polite">
        {items.length === 0 ? (
          <div className="simulate-suggestions">
            <p className="muted">Probá con un mensaje de ejemplo:</p>
            <div className="simulate-suggestion-list">
              {suggestions.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    void sendMessage(suggestion)
                  }}
                  disabled={isSending}
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {items.map((item) =>
          item.kind === 'escalate' ? (
            <div key={item.id} className="message-bubble simulate-note">
              <p>Acá la conversación pasaría a tu equipo: {item.reason}</p>
            </div>
          ) : (
            <div key={item.id} className={`message-row message-from-${item.sender}`}>
              {item.sender !== 'contact' ? (
                <span className="message-sender">{item.sender === 'bot' ? 'IA' : 'Vos'}</span>
              ) : null}
              <div className="message-bubble">
                <p>{item.content}</p>
                {item.note ? <p className="simulate-approval-note">{item.note}</p> : null}
              </div>
            </div>
          ),
        )}
        {isSending ? <p className="muted">Pensando…</p> : null}
        <div ref={listEndRef} />
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <form className="chat-input-area" onSubmit={(event) => void handleSubmit(event)}>
        <input
          ref={inputRef}
          type="text"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Mensaje del cliente"
          aria-label="Mensaje del cliente"
          disabled={isSending}
        />
        <button type="submit" disabled={isSending || draft.trim() === ''}>
          {isSending ? 'Enviando…' : 'Enviar'}
        </button>
      </form>
    </>
  )
}
