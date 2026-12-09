import { useState, type FormEvent, useCallback, useEffect } from 'react'
import {
  ApiError,
  apiFetch,
  createAgentProfile,
  deleteAgentProfile,
  getAgentProfiles,
  getBusinessInfo,
  updateAgentProfile,
  updateBusinessInfo,
  type AgentAutonomyLevel,
  type AgentProfile,
  type AgentRole,
  type BuiltInActionId,
  type BusinessInfo,
  type DerivarCuando,
} from '../lib/api.ts'
import { SimulateAgentModal } from './SimulateAgentModal.tsx'
import { useToast } from '../context/ToastContext.tsx'
import { useAuth } from '../context/AuthContext.tsx'
import { BusinessInfoFields, EMPTY_BUSINESS_INFO, cleanBusinessInfo } from './BusinessInfoFields.tsx'
import { AssistantVoiceFields, type AssistantVoice, parseAssistantSettings, buildAssistantSettingsPayload } from './AssistantVoiceFields.tsx'

interface KnowledgeBasePair {
  key: string
  value: string
}

interface TeamMember {
  id: string
  role: 'admin' | 'agent'
}

const DEFAULT_ESCALATION_RULES = {
  keywords: [] as string[],
  maxAttempts: 3,
}

const ALL_BUILT_IN_ACTIONS: BuiltInActionId[] = ['schedule_appointment', 'create_payment_link']

const FAQ_PLACEHOLDERS = [
  '¿Hacen envíos?',
  '¿Cuánto sale…?',
  '¿Tienen opciones sin TACC?',
] as const

const INVALID_KNOWLEDGE_BASE_JSON =
  'El formato de las preguntas frecuentes no es un JSON válido.'

const ROLE_LABELS: Record<AgentRole, string> = {
  customer_service: 'Atención al cliente',
  post_sale: 'Posventa',
  sales_prospecting: 'Ventas salientes',
  custom: 'Personalizado',
}

const ROLE_OPTIONS = Object.entries(ROLE_LABELS) as Array<[AgentRole, string]>

const AUTONOMY_OPTIONS: Array<{ value: AgentAutonomyLevel; label: string; help: string }> = [
  {
    value: 'auto_resolve',
    label: 'Responder sola',
    help: 'Contesta directo, sin pedir permiso.',
  },
  {
    value: 'requires_approval',
    label: 'Pedir aprobación',
    help: 'Escribe la respuesta y alguien de tu equipo la aprueba antes de mandarla.',
  },
  {
    value: 'always_escalate',
    label: 'Siempre una persona',
    help: 'No responde: cada conversación pasa directo a tu equipo.',
  },
]

const DERIVAR_OPTIONS: Array<{ value: DerivarCuando; label: string }> = [
  { value: 'reclamo', label: 'Tiene un reclamo o está enojado' },
  { value: 'pide_persona', label: 'Pide hablar con una persona' },
  { value: 'no_sabe', label: 'Pregunta algo que no está en tus datos' },
  { value: 'pagos_facturas', label: 'Consulta por pagos o facturas' },
  { value: 'datos_sensibles', label: 'Comparte datos personales sensibles' },
]

function knowledgeValueToText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  const serialized = JSON.stringify(value)
  return typeof serialized === 'string' ? serialized : ''
}

function knowledgeBaseToPairs(knowledgeBase: unknown): KnowledgeBasePair[] {
  if (
    typeof knowledgeBase !== 'object' ||
    knowledgeBase === null ||
    Array.isArray(knowledgeBase)
  ) {
    return []
  }
  return Object.entries(knowledgeBase).map(([key, value]) => ({
    key,
    value: knowledgeValueToText(value),
  }))
}

function pairsToKnowledgeBase(pairs: KnowledgeBasePair[]): Record<string, string> {
  const knowledgeBase: Record<string, string> = {}
  for (const pair of pairs) {
    const key = pair.key.trim()
    if (key === '') {
      continue
    }
    knowledgeBase[key] = pair.value
  }
  return knowledgeBase
}

function rulesOf(value: unknown): { keywords: string[]; maxAttempts: number } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return DEFAULT_ESCALATION_RULES
  }
  const record = value as { keywords?: unknown; maxAttempts?: unknown }
  return {
    keywords: Array.isArray(record.keywords)
      ? record.keywords.filter((item): item is string => typeof item === 'string')
      : [],
    maxAttempts: typeof record.maxAttempts === 'number' ? record.maxAttempts : 3,
  }
}

function BusinessInfoBlock({ isAdmin }: { isAdmin: boolean }) {
  const [form, setForm] = useState<BusinessInfo>(EMPTY_BUSINESS_INFO)
  const [isLoading, setIsLoading] = useState(true)
  const [isSaving, setIsSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setIsLoading(true)
    getBusinessInfo()
      .then((data) => {
        if (cancelled) return
        const info = data.businessInfo ?? {}
        setForm({ ...EMPTY_BUSINESS_INFO, ...info })
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(
            caught instanceof ApiError
              ? caught.message
              : 'No se pudieron cargar los datos del negocio.',
          )
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!isAdmin) {
      return
    }
    setError(null)
    setSavedFlash(false)
    setIsSaving(true)
    try {
      const saved = await updateBusinessInfo(cleanBusinessInfo(form))
      const info = saved.businessInfo ?? {}
      setForm({ ...EMPTY_BUSINESS_INFO, ...info })
      setSavedFlash(true)
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.status === 403
            ? 'Solo un administrador puede cambiar esto.'
            : caught.message
          : 'No se pudieron guardar los datos del negocio.',
      )
    } finally {
      setIsSaving(false)
    }
  }

  const fieldsDisabled = isSaving || isLoading || !isAdmin

  return (
    <form className="settings-form" onSubmit={(event) => void handleSubmit(event)}>
      <h3 className="h3">Tu negocio</h3>
      <p className="muted">
        Estos datos los usan todos tus asistentes para responder con información real.
      </p>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {savedFlash ? (
        <p className="form-success" role="status">
          Datos del negocio guardados.
        </p>
      ) : null}

      <BusinessInfoFields
        value={form}
        onChange={setForm}
        disabled={fieldsDisabled}
        idPrefix="business"
      />

      {isAdmin ? (
        <button type="submit" className="btn btn-ink" disabled={fieldsDisabled}>
          {isSaving ? 'Guardando…' : savedFlash ? 'Guardado' : 'Guardar datos del negocio'}
        </button>
      ) : (
        <p className="muted">Solo un administrador puede cambiar esto.</p>
      )}
    </form>
  )
}

interface ProfileEditorProps {
  profile: AgentProfile | null
  onSaved: (profile: AgentProfile) => void
  onCancel: () => void
  onSimulate: (profile: AgentProfile) => void
}

function ProfileEditor({ profile, onSaved, onCancel, onSimulate }: ProfileEditorProps) {
  const fieldPrefix = profile?.id ?? 'new'
  const initialSettings = parseAssistantSettings(profile?.assistantSettings)
  const [name, setName] = useState(profile?.name ?? '')
  const [role, setRole] = useState<AgentRole>(profile?.role ?? 'customer_service')
  const [voice, setVoice] = useState<AssistantVoice>({
    nombreAsistente: initialSettings.nombreAsistente,
    tono: initialSettings.tono,
    trato: initialSettings.trato,
  })
  const [autonomyLevel, setAutonomyLevel] = useState<AgentAutonomyLevel>(
    profile?.autonomyLevel ?? 'auto_resolve',
  )
  const [actionsEnabled, setActionsEnabled] = useState(profile?.actionsEnabled ?? false)
  const [enabledBuiltInActions, setEnabledBuiltInActions] = useState<BuiltInActionId[]>(
    profile?.enabledBuiltInActions ?? [],
  )
  const [derivarCuando, setDerivarCuando] = useState<DerivarCuando[]>(initialSettings.derivarCuando)
  const [derivarOtros, setDerivarOtros] = useState(initialSettings.derivarOtros)
  const [systemPrompt, setSystemPrompt] = useState(profile?.systemPrompt ?? '')
  const [knowledgeBasePairs, setKnowledgeBasePairs] = useState<KnowledgeBasePair[]>(
    knowledgeBaseToPairs(profile?.knowledgeBase),
  )
  const [knowledgeBaseJson, setKnowledgeBaseJson] = useState(
    JSON.stringify(profile?.knowledgeBase ?? {}, null, 2),
  )
  const [isAdvancedKnowledgeMode, setIsAdvancedKnowledgeMode] = useState(false)
  const initialRules = rulesOf(profile?.escalationRules ?? DEFAULT_ESCALATION_RULES)
  const [escalationRulesJson, setEscalationRulesJson] = useState(
    JSON.stringify(profile?.escalationRules ?? DEFAULT_ESCALATION_RULES, null, 2),
  )
  const [keywords, setKeywords] = useState(initialRules.keywords.join(', '))
  const [maxAttempts, setMaxAttempts] = useState<number | ''>(initialRules.maxAttempts)

  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)

  useEffect(() => {
    try {
      const parsedRules = JSON.parse(escalationRulesJson) as {
        keywords?: unknown
        maxAttempts?: unknown
      }
      if (Array.isArray(parsedRules.keywords)) {
        setKeywords(parsedRules.keywords.join(', '))
      }
      if (typeof parsedRules.maxAttempts === 'number') {
        setMaxAttempts(parsedRules.maxAttempts)
      }
    } catch {
      // Si el JSON no es válido, el error se muestra al guardar.
    }
  }, [escalationRulesJson])

  const handleKeywordsChange = useCallback(
    (value: string) => {
      setKeywords(value)
      try {
        const parsedRules = JSON.parse(escalationRulesJson) as Record<string, unknown>
        const newKeywords = value
          .split(',')
          .map((keyword) => keyword.trim())
          .filter(Boolean)
        setEscalationRulesJson(JSON.stringify({ ...parsedRules, keywords: newKeywords }, null, 2))
      } catch {
        // Si el JSON no es válido, el error se muestra al guardar.
      }
    },
    [escalationRulesJson],
  )

  const handleMaxAttemptsChange = useCallback(
    (value: number | '') => {
      setMaxAttempts(value)
      try {
        const parsedRules = JSON.parse(escalationRulesJson) as Record<string, unknown>
        setEscalationRulesJson(
          JSON.stringify({ ...parsedRules, maxAttempts: Number(value) }, null, 2),
        )
      } catch {
        // Si el JSON no es válido, el error se muestra al guardar.
      }
    },
    [escalationRulesJson],
  )

  const updateKnowledgePair = useCallback(
    (index: number, field: keyof KnowledgeBasePair, value: string) => {
      setKnowledgeBasePairs((current) =>
        current.map((pair, pairIndex) =>
          pairIndex === index ? { ...pair, [field]: value } : pair,
        ),
      )
    },
    [],
  )

  const removeKnowledgePair = useCallback((index: number) => {
    setKnowledgeBasePairs((current) => current.filter((_, pairIndex) => pairIndex !== index))
  }, [])

  const addKnowledgePair = useCallback(() => {
    setKnowledgeBasePairs((current) => [...current, { key: '', value: '' }])
  }, [])

  const enableAdvancedKnowledgeMode = useCallback(() => {
    setKnowledgeBaseJson(JSON.stringify(pairsToKnowledgeBase(knowledgeBasePairs), null, 2))
    setError(null)
    setIsAdvancedKnowledgeMode(true)
  }, [knowledgeBasePairs])

  const enableSimpleKnowledgeMode = useCallback(() => {
    let parsed: unknown
    try {
      parsed = JSON.parse(knowledgeBaseJson)
    } catch {
      setSuccess(null)
      setError(INVALID_KNOWLEDGE_BASE_JSON)
      setIsAdvancedKnowledgeMode(false)
      return
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      setSuccess(null)
      setError(INVALID_KNOWLEDGE_BASE_JSON)
      setIsAdvancedKnowledgeMode(false)
      return
    }

    setKnowledgeBasePairs(knowledgeBaseToPairs(parsed))
    setError(null)
    setIsAdvancedKnowledgeMode(false)
  }, [knowledgeBaseJson])

  const toggleDerivar = useCallback((value: DerivarCuando) => {
    setDerivarCuando((current) =>
      current.includes(value) ? current.filter((item) => item !== value) : [...current, value],
    )
  }, [])

  const handleActionsToggle = useCallback((checked: boolean) => {
    setActionsEnabled(checked)
    setEnabledBuiltInActions(checked ? [...ALL_BUILT_IN_ACTIONS] : [])
  }, [])

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setError(null)
      setSuccess(null)

      const trimmedName = name.trim()
      if (!trimmedName) {
        setError('El asistente necesita un nombre.')
        return
      }

      setIsSaving(true)

      let parsedKnowledgeBase: Record<string, unknown>
      let parsedEscalationRules: Record<string, unknown>

      if (isAdvancedKnowledgeMode) {
        try {
          parsedKnowledgeBase = JSON.parse(knowledgeBaseJson) as Record<string, unknown>
        } catch {
          setError(INVALID_KNOWLEDGE_BASE_JSON)
          setIsSaving(false)
          return
        }
      } else {
        parsedKnowledgeBase = pairsToKnowledgeBase(knowledgeBasePairs)
      }

      try {
        parsedEscalationRules = JSON.parse(escalationRulesJson) as Record<string, unknown>
      } catch {
        setError('El formato de las reglas avanzadas no es un JSON válido.')
        setIsSaving(false)
        return
      }

      const body = {
        name: trimmedName,
        role,
        autonomyLevel,
        actionsEnabled: autonomyLevel === 'auto_resolve' && actionsEnabled,
        enabledBuiltInActions:
          autonomyLevel === 'auto_resolve' && actionsEnabled ? enabledBuiltInActions : [],
        systemPrompt,
        knowledgeBase: parsedKnowledgeBase,
        escalationRules: parsedEscalationRules,
        assistantSettings: buildAssistantSettingsPayload({
          nombreAsistente: voice.nombreAsistente,
          tono: voice.tono,
          trato: voice.trato,
          derivarCuando,
          derivarOtros,
        }),
      }

      try {
        const saved = profile
          ? await updateAgentProfile(profile.id, { ...body, isDefault: profile.isDefault })
          : await createAgentProfile(body)
        onSaved(saved)
        setSuccess(profile ? 'Asistente guardado.' : 'Asistente creado.')
      } catch (caught) {
        setError(
          caught instanceof ApiError ? caught.message : 'Error al guardar el asistente.',
        )
      } finally {
        setIsSaving(false)
      }
    },
    [
      name,
      role,
      autonomyLevel,
      actionsEnabled,
      enabledBuiltInActions,
      systemPrompt,
      isAdvancedKnowledgeMode,
      knowledgeBasePairs,
      knowledgeBaseJson,
      escalationRulesJson,
      derivarCuando,
      derivarOtros,
      profile,
      onSaved,
      voice,
    ],
  )

  return (
    <form onSubmit={handleSubmit} className="settings-form agent-profile-editor">
      <h4>{profile ? `Editar ${profile.name}` : 'Nuevo asistente'}</h4>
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

      <label htmlFor={`${fieldPrefix}-name`}>Nombre</label>
      <input
        id={`${fieldPrefix}-name`}
        type="text"
        value={name}
        onChange={(event) => setName(event.target.value)}
        disabled={isSaving}
      />

      <label htmlFor={`${fieldPrefix}-role`}>Área</label>
      <select
        id={`${fieldPrefix}-role`}
        value={role}
        onChange={(event) => setRole(event.target.value as AgentRole)}
        disabled={isSaving}
      >
        {ROLE_OPTIONS.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>

      <AssistantVoiceFields
        value={voice}
        onChange={setVoice}
        disabled={isSaving}
        idPrefix={fieldPrefix}
      />

      <fieldset className="autonomy-options">
        <legend>Qué puede hacer sola</legend>
        {AUTONOMY_OPTIONS.map((option) => (
          <div key={option.value} className="autonomy-option">
            <label
              className="autonomy-option-label"
              htmlFor={`${fieldPrefix}-autonomy-${option.value}`}
            >
              <input
                id={`${fieldPrefix}-autonomy-${option.value}`}
                type="radio"
                name={`${fieldPrefix}-autonomy`}
                value={option.value}
                checked={autonomyLevel === option.value}
                onChange={() => setAutonomyLevel(option.value)}
                disabled={isSaving}
              />
              {option.label}
            </label>
            <p className="muted autonomy-option-help">{option.help}</p>
          </div>
        ))}
        {autonomyLevel === 'auto_resolve' ? (
          <label className="autonomy-option-label" htmlFor={`${fieldPrefix}-actions-enabled`}>
            <input
              id={`${fieldPrefix}-actions-enabled`}
              type="checkbox"
              checked={actionsEnabled}
              onChange={(event) => handleActionsToggle(event.target.checked)}
              disabled={isSaving}
            />
            Puede agendar turnos y mandar links de pago
          </label>
        ) : (
          <p className="muted autonomy-option-help">
            Agendar turnos y links de pago solo están disponibles con «Responder sola».
          </p>
        )}
      </fieldset>

      <div className="knowledge-base-header">
        <h4>Preguntas frecuentes</h4>
      </div>
      <p className="muted">Las preguntas que más te hacen y cómo responderlas.</p>
      {isAdvancedKnowledgeMode ? null : knowledgeBasePairs.length === 0 ? (
        <div className="knowledge-base-editor">
          {FAQ_PLACEHOLDERS.map((example) => (
            <div className="knowledge-base-row" key={example}>
              <input type="text" value={example} disabled readOnly aria-hidden="true" />
              <textarea
                value=""
                placeholder="Tu respuesta…"
                rows={2}
                disabled
                readOnly
                className="knowledge-base-answer"
                aria-hidden="true"
              />
            </div>
          ))}
          <button
            type="button"
            className="button-add"
            onClick={addKnowledgePair}
            disabled={isSaving}
          >
            + Agregar pregunta
          </button>
        </div>
      ) : (
        <div className="knowledge-base-editor">
          {knowledgeBasePairs.map((pair, index) => (
            <div className="knowledge-base-row" key={`${fieldPrefix}-pair-${index}`}>
              <label htmlFor={`${fieldPrefix}-key-${index}`}>Pregunta o tema</label>
              <input
                id={`${fieldPrefix}-key-${index}`}
                type="text"
                value={pair.key}
                onChange={(event) => updateKnowledgePair(index, 'key', event.target.value)}
                placeholder="Ej. Horario de atención"
                disabled={isSaving}
              />
              <label htmlFor={`${fieldPrefix}-value-${index}`}>Respuesta</label>
              <textarea
                id={`${fieldPrefix}-value-${index}`}
                value={pair.value}
                onChange={(event) => updateKnowledgePair(index, 'value', event.target.value)}
                placeholder="Ej. Lunes a viernes de 9 a 18hs"
                rows={3}
                disabled={isSaving}
                className="knowledge-base-answer"
              />
              <button
                type="button"
                className="button-remove"
                onClick={() => removeKnowledgePair(index)}
                disabled={isSaving}
              >
                Quitar
              </button>
            </div>
          ))}
          <button
            type="button"
            className="button-add"
            onClick={addKnowledgePair}
            disabled={isSaving}
          >
            + Agregar pregunta
          </button>
        </div>
      )}

      <fieldset className="autonomy-options">
        <legend>Cuándo pasa la conversación a una persona</legend>
        {DERIVAR_OPTIONS.map((option) => (
          <label
            key={option.value}
            className="autonomy-option-label"
            htmlFor={`${fieldPrefix}-derivar-${option.value}`}
          >
            <input
              id={`${fieldPrefix}-derivar-${option.value}`}
              type="checkbox"
              checked={derivarCuando.includes(option.value)}
              onChange={() => toggleDerivar(option.value)}
              disabled={isSaving}
            />
            {option.label}
          </label>
        ))}
        <label htmlFor={`${fieldPrefix}-derivar-otros`}>Otros casos</label>
        <textarea
          id={`${fieldPrefix}-derivar-otros`}
          value={derivarOtros}
          onChange={(event) => setDerivarOtros(event.target.value)}
          placeholder="Ej. Pedidos mayores a 50 personas."
          rows={2}
          disabled={isSaving}
        />
      </fieldset>

      <details className="agent-advanced-options">
        <summary>Opciones avanzadas</summary>
        <label htmlFor={`${fieldPrefix}-prompt`}>Instrucciones adicionales</label>
        <textarea
          id={`${fieldPrefix}-prompt`}
          value={systemPrompt}
          onChange={(event) => setSystemPrompt(event.target.value)}
          rows={4}
          disabled={isSaving}
        />

        <label htmlFor={`${fieldPrefix}-keywords`}>
          Palabras que pasan directo a una persona (separadas por coma)
        </label>
        <input
          id={`${fieldPrefix}-keywords`}
          type="text"
          value={keywords}
          onChange={(event) => handleKeywordsChange(event.target.value)}
          disabled={isSaving}
        />

        <label htmlFor={`${fieldPrefix}-attempts`}>
          Respuestas de la IA antes de pasar a una persona
        </label>
        <input
          id={`${fieldPrefix}-attempts`}
          type="number"
          value={maxAttempts}
          onChange={(event) =>
            handleMaxAttemptsChange(event.target.value === '' ? '' : Number(event.target.value))
          }
          min={1}
          disabled={isSaving}
        />

        <div className="knowledge-base-header">
          <h4>Editar preguntas frecuentes como JSON</h4>
          <button
            type="button"
            className="button-link"
            onClick={
              isAdvancedKnowledgeMode ? enableSimpleKnowledgeMode : enableAdvancedKnowledgeMode
            }
            disabled={isSaving}
          >
            {isAdvancedKnowledgeMode ? 'Volver al editor simple' : 'Abrir editor JSON'}
          </button>
        </div>
        {isAdvancedKnowledgeMode ? (
          <>
            <label htmlFor={`${fieldPrefix}-knowledge`}>Preguntas frecuentes (JSON)</label>
            <textarea
              id={`${fieldPrefix}-knowledge`}
              value={knowledgeBaseJson}
              onChange={(event) => setKnowledgeBaseJson(event.target.value)}
              rows={10}
              disabled={isSaving}
              className="json-textarea"
            />
          </>
        ) : null}
      </details>

      <div className="agent-profile-editor-actions">
        <button type="submit" className="btn btn-ink" disabled={isSaving}>
          {isSaving ? 'Guardando…' : 'Guardar asistente'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={isSaving}>
          Cancelar
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            if (profile) {
              onSimulate(profile)
            }
          }}
          disabled={isSaving || !profile}
          title={profile ? undefined : 'Guardá el asistente para poder probarlo'}
        >
          Probar cómo responde
        </button>
      </div>
    </form>
  )
}

export function AgentProfilesSettings() {
  const toast = useToast()
  const { userId } = useAuth()
  const [isAdmin, setIsAdmin] = useState(true)
  const [profiles, setProfiles] = useState<AgentProfile[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [simulating, setSimulating] = useState<AgentProfile | null>(null)

  useEffect(() => {
    if (!userId) {
      setIsAdmin(false)
      return
    }
    let cancelled = false
    apiFetch<TeamMember[]>('/team')
      .then((members) => {
        if (!cancelled) {
          const me = members.find((member) => member.id === userId)
          setIsAdmin(me?.role === 'admin')
        }
      })
      .catch(() => {
        if (!cancelled) {
          setIsAdmin(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [userId])

  const loadProfiles = useCallback(async () => {
    const data = await getAgentProfiles()
    setProfiles(data)
  }, [])

  useEffect(() => {
    let cancelled = false
    setIsLoading(true)
    setError(null)
    getAgentProfiles()
      .then((data) => {
        if (!cancelled) {
          setProfiles(data)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(
            caught instanceof ApiError
              ? caught.message
              : 'Error al cargar los asistentes.',
          )
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handleSaved = useCallback(
    (saved: AgentProfile) => {
      setProfiles((current) => {
        const exists = current.some((profile) => profile.id === saved.id)
        const next = exists
          ? current.map((profile) => (profile.id === saved.id ? saved : profile))
          : [...current, saved]
        return next.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      })
      setIsCreating(false)
      setEditingId(saved.id)
      toast.success(saved.id === editingId ? 'Asistente guardado.' : 'Asistente creado.')
    },
    [editingId, toast],
  )

  async function handleMakeDefault(profile: AgentProfile) {
    setError(null)
    setBusyId(profile.id)
    try {
      await updateAgentProfile(profile.id, {
        name: profile.name,
        role: profile.role,
        systemPrompt: profile.systemPrompt,
        knowledgeBase:
          typeof profile.knowledgeBase === 'object' &&
          profile.knowledgeBase !== null &&
          !Array.isArray(profile.knowledgeBase)
            ? (profile.knowledgeBase as Record<string, unknown>)
            : {},
        escalationRules:
          typeof profile.escalationRules === 'object' &&
          profile.escalationRules !== null &&
          !Array.isArray(profile.escalationRules)
            ? (profile.escalationRules as Record<string, unknown>)
            : {},
        autonomyLevel: profile.autonomyLevel,
        actionsEnabled: profile.actionsEnabled,
        enabledBuiltInActions: profile.enabledBuiltInActions,
        assistantSettings: buildAssistantSettingsPayload(
          parseAssistantSettings(profile.assistantSettings),
        ),
        isDefault: true,
      })
      await loadProfiles()
      toast.success(`${profile.name} es el asistente predeterminado.`)
    } catch (caught) {
      toast.error(
        caught instanceof ApiError
          ? caught.message
          : 'No se pudo marcar el asistente como predeterminado.',
      )
    } finally {
      setBusyId(null)
    }
  }

  async function handleDelete(profile: AgentProfile) {
    setError(null)
    setBusyId(profile.id)
    try {
      await deleteAgentProfile(profile.id)
      setProfiles((current) => current.filter((item) => item.id !== profile.id))
      if (editingId === profile.id) {
        setEditingId(null)
      }
      toast.success(`Asistente borrado: ${profile.name}`)
    } catch (caught) {
      toast.error(caught instanceof ApiError ? caught.message : 'No se pudo borrar el asistente.')
    } finally {
      setBusyId(null)
    }
  }

  const editingProfile = profiles.find((profile) => profile.id === editingId) ?? null

  return (
    <div className="card settings-section">
      <BusinessInfoBlock isAdmin={isAdmin} />

      <h3 className="h3">Tus asistentes</h3>
      <p className="muted">
        Cada asistente atiende un área. Las conversaciones nuevas usan el predeterminado.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {isLoading ? (
        <p className="muted">Cargando asistentes…</p>
      ) : (
        <ul className="agent-profile-list">
          {profiles.map((profile) => (
            <li key={profile.id} className="agent-profile-card">
              <div className="agent-profile-card-main">
                <strong>{profile.name}</strong>
                <span className="tag tag-sage">{ROLE_LABELS[profile.role]}</span>
                {profile.isDefault ? <span className="tag tag-amber">Predeterminado</span> : null}
              </div>
              <div className="agent-profile-card-actions">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setSimulating(profile)}
                  disabled={busyId === profile.id}
                >
                  Probar
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setIsCreating(false)
                    setEditingId(profile.id)
                  }}
                  disabled={busyId === profile.id}
                >
                  Editar
                </button>
                {profile.isDefault ? null : (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      void handleMakeDefault(profile)
                    }}
                    disabled={busyId === profile.id}
                  >
                    Marcar como predeterminado
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => {
                    void handleDelete(profile)
                  }}
                  disabled={busyId === profile.id}
                >
                  Borrar
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {!isLoading && !isCreating && !editingProfile ? (
        <button
          type="button"
          className="btn btn-ink"
          onClick={() => {
            setEditingId(null)
            setIsCreating(true)
          }}
        >
          Crear asistente
        </button>
      ) : null}

      {isCreating ? (
        <ProfileEditor
          key="new-profile"
          profile={null}
          onSaved={handleSaved}
          onCancel={() => setIsCreating(false)}
          onSimulate={setSimulating}
        />
      ) : null}

      {editingProfile ? (
        <ProfileEditor
          key={editingProfile.id}
          profile={editingProfile}
          onSaved={handleSaved}
          onCancel={() => setEditingId(null)}
          onSimulate={setSimulating}
        />
      ) : null}

      {simulating ? (
        <SimulateAgentModal
          profileId={simulating.id}
          profileName={simulating.name}
          onClose={() => setSimulating(null)}
        />
      ) : null}
    </div>
  )
}
