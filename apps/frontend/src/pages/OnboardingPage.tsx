import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, Navigate } from 'react-router-dom'
import {
  AssistantVoiceFields,
  buildAssistantSettingsPayload,
  parseAssistantSettings,
  type AssistantVoice,
} from '../components/AssistantVoiceFields.tsx'
import {
  BusinessInfoFields,
  EMPTY_BUSINESS_INFO,
  cleanBusinessInfo,
} from '../components/BusinessInfoFields.tsx'
import { KoraMark } from '../components/KoraMark.tsx'
import { SimulateAgentChat } from '../components/SimulateAgentChat.tsx'
import { WebChatSettings } from '../components/WebChatSettings.tsx'
import { WhatsAppSettings } from '../components/WhatsAppSettings.tsx'
import {
  ApiError,
  getAgentProfiles,
  getBusinessInfo,
  getChannels,
  getOnboarding,
  isProductInactiveError,
  isProductNotEnabledError,
  updateAgentProfile,
  updateBusinessInfo,
  updateOnboarding,
  type AgentProfile,
  type BusinessInfo,
  type Channel,
  type OnboardingState,
} from '../lib/api.ts'

const STEP_TITLES = [
  'Contanos de tu negocio',
  'Probá cómo responde',
  'Conectá un canal',
] as const

type ChannelChoice = 'whatsapp' | 'webchat'

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function pickDefaultProfile(profiles: AgentProfile[]): AgentProfile | null {
  return profiles.find((profile) => profile.isDefault) ?? profiles[0] ?? null
}

function buildSuggestions(businessInfo: BusinessInfo): string[] {
  const first = businessInfo.horarios?.trim()
    ? '¿Qué horarios tienen?'
    : '¿Dónde están?'
  return [first, '¿Cómo puedo pagar?', 'Quiero hacer un reclamo.']
}

export function OnboardingPage() {
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'redirect'>('loading')
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null)
  const [uiStep, setUiStep] = useState<1 | 2 | 3>(1)
  const [finished, setFinished] = useState(false)
  const [goHome, setGoHome] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [businessInfo, setBusinessInfo] = useState<BusinessInfo>(EMPTY_BUSINESS_INFO)
  const [voice, setVoice] = useState<AssistantVoice>({
    nombreAsistente: '',
    tono: 'cercano',
    trato: 'vos',
  })
  const [profile, setProfile] = useState<AgentProfile | null>(null)

  const [channels, setChannels] = useState<Channel[]>([])
  const [channelChoice, setChannelChoice] = useState<ChannelChoice | null>(null)

  const [saving, setSaving] = useState(false)
  const [stepError, setStepError] = useState<string | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    async function load() {
      try {
        const [onboardingData, profiles, business, channelList] = await Promise.all([
          getOnboarding(),
          getAgentProfiles().catch(() => [] as AgentProfile[]),
          getBusinessInfo().catch(() => ({ businessInfo: EMPTY_BUSINESS_INFO })),
          getChannels().catch(() => [] as Channel[]),
        ])

        if (cancelled) return

        if (!onboardingData.canEdit) {
          setLoadState('redirect')
          return
        }

        const selected = pickDefaultProfile(profiles)
        const parsed = parseAssistantSettings(selected?.assistantSettings)
        const info = { ...EMPTY_BUSINESS_INFO, ...business.businessInfo }

        setOnboarding(onboardingData)
        setProfile(selected)
        setBusinessInfo(info)
        setVoice({
          nombreAsistente: parsed.nombreAsistente,
          tono: parsed.tono,
          trato: parsed.trato,
        })
        setChannels(channelList)

        if (onboardingData.status === 'pending') {
          const step = onboardingData.step
          setUiStep(step === 2 || step === 3 ? step : 1)
        } else {
          setUiStep(1)
        }

        setLoadState('ready')
      } catch (caught) {
        if (cancelled) return
        if (isProductInactiveError(caught) || isProductNotEnabledError(caught)) {
          setLoadState('redirect')
          return
        }
        setLoadError(
          caught instanceof ApiError
            ? caught.message
            : 'No se pudo cargar el asistente de bienvenida.',
        )
        setLoadState('ready')
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [])

  const handleChannelUpdate = useCallback((updated: Channel) => {
    setChannels((current) => {
      const exists = current.some((channel) => channel.id === updated.id)
      if (exists) {
        return current.map((channel) =>
          channel.id === updated.id ? { ...channel, ...updated } : channel,
        )
      }
      return [...current, updated]
    })
  }, [])

  const whatsappChannel = useMemo(
    () => channels.find((channel) => channel.type === 'whatsapp') ?? null,
    [channels],
  )
  const webChatChannel = useMemo(
    () => channels.find((channel) => channel.type === 'webchat') ?? null,
    [channels],
  )
  const hasConnectedChannel = useMemo(
    () => channels.some((channel) => channel.status === 'connected'),
    [channels],
  )

  const suggestions = useMemo(() => buildSuggestions(businessInfo), [businessInfo])

  async function handleStep1Next() {
    setStepError(null)
    setValidationError(null)

    const rubro = businessInfo.rubro?.trim() ?? ''
    const descripcion = businessInfo.descripcion?.trim() ?? ''
    if (!rubro || !descripcion) {
      setValidationError('Completá el rubro y qué hacés / qué vendés para continuar.')
      return
    }

    setSaving(true)
    try {
      await updateBusinessInfo(cleanBusinessInfo(businessInfo))

      if (profile) {
        const existing = parseAssistantSettings(profile.assistantSettings)
        const assistantSettings = buildAssistantSettingsPayload({
          nombreAsistente: voice.nombreAsistente,
          tono: voice.tono,
          trato: voice.trato,
          derivarCuando: existing.derivarCuando,
          derivarOtros: existing.derivarOtros,
        })
        const saved = await updateAgentProfile(profile.id, {
          name: profile.name,
          role: profile.role,
          systemPrompt: profile.systemPrompt,
          knowledgeBase: asRecord(profile.knowledgeBase),
          escalationRules: asRecord(profile.escalationRules),
          autonomyLevel: profile.autonomyLevel,
          actionsEnabled: profile.actionsEnabled,
          enabledBuiltInActions: profile.enabledBuiltInActions,
          assistantSettings,
          isDefault: profile.isDefault,
        })
        setProfile(saved)
      }

      const next = await updateOnboarding({ step: 2 })
      setOnboarding(next)
      setUiStep(2)
    } catch (caught) {
      setStepError(
        caught instanceof ApiError
          ? caught.message
          : 'No se pudieron guardar los datos. Probá de nuevo.',
      )
    } finally {
      setSaving(false)
    }
  }

  async function handleStep2Next() {
    setStepError(null)
    setSaving(true)
    try {
      const next = await updateOnboarding({ step: 3 })
      setOnboarding(next)
      setUiStep(3)
    } catch (caught) {
      setStepError(
        caught instanceof ApiError
          ? caught.message
          : 'No se pudo avanzar. Probá de nuevo.',
      )
    } finally {
      setSaving(false)
    }
  }

  async function handleFinish() {
    setStepError(null)

    // Revisar el flujo cuando ya está completed: Terminar solo vuelve al inicio.
    if (onboarding?.status === 'completed') {
      setGoHome(true)
      return
    }

    setSaving(true)
    try {
      const next = await updateOnboarding({ status: 'completed' })
      setOnboarding(next)
      setFinished(true)
    } catch (caught) {
      setStepError(
        caught instanceof ApiError
          ? caught.message
          : 'No se pudo terminar. Probá de nuevo.',
      )
    } finally {
      setSaving(false)
    }
  }

  if (loadState === 'redirect' || goHome) {
    return <Navigate to="/" replace />
  }

  if (loadState === 'loading') {
    return (
      <div className="onboarding-page">
        <p className="muted onboarding-loading">Cargando…</p>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="onboarding-page">
        <header className="onboarding-header">
          <Link to="/" className="brand" aria-label="Kora, ir al inicio">
            <KoraMark size={30} />
            <span className="brand-word">kora</span>
          </Link>
          <Link to="/" className="link-underline">
            Ir al inicio
          </Link>
        </header>
        <div className="onboarding-body">
          <p className="form-error" role="alert">
            {loadError}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="onboarding-page page-enter">
      <header className="onboarding-header">
        <Link to="/" className="brand" aria-label="Kora, ir al inicio">
          <KoraMark size={30} />
          <span className="brand-word">kora</span>
        </Link>

        {!finished ? (
          <nav className="onboarding-steps" aria-label="Progreso">
            <p className="eyebrow onboarding-step-label">Paso {uiStep} de 3</p>
            <ol className="onboarding-step-list">
              {STEP_TITLES.map((title, index) => {
                const stepNum = (index + 1) as 1 | 2 | 3
                const isCurrent = stepNum === uiStep
                const isDone = stepNum < uiStep
                return (
                  <li
                    key={title}
                    className={
                      isCurrent
                        ? 'onboarding-step is-current'
                        : isDone
                          ? 'onboarding-step is-done'
                          : 'onboarding-step'
                    }
                    aria-current={isCurrent ? 'step' : undefined}
                  >
                    <span className="onboarding-step-num">{stepNum}</span>
                    <span className="onboarding-step-title">{title}</span>
                  </li>
                )
              })}
            </ol>
          </nav>
        ) : (
          <span className="eyebrow">Listo</span>
        )}

        {!finished ? (
          <Link to="/" className="link-underline onboarding-skip">
            Salir y seguir después
          </Link>
        ) : null}
      </header>

      <div className="onboarding-body">
        {finished ? (
          <section className="card onboarding-card">
            <h1 className="h3">
              {hasConnectedChannel
                ? '¡Listo! Tu asistente ya está atendiendo.'
                : 'Tu asistente está listo. Cuando conectes un canal empieza a responder.'}
            </h1>
            <div className="onboarding-actions">
              <Link to="/" className="btn btn-ink">
                Ir al inicio
              </Link>
              {hasConnectedChannel ? (
                <Link to="/bandeja" className="btn btn-ghost">
                  Ver conversaciones
                </Link>
              ) : null}
            </div>
          </section>
        ) : null}

        {!finished && uiStep === 1 ? (
          <section className="card onboarding-card">
            <p className="eyebrow">Paso 1</p>
            <h1 className="h3">{STEP_TITLES[0]}</h1>
            <p className="muted">
              Con esto tu asistente responde con información real. Te lleva 2 minutos.
            </p>

            <div className="settings-form onboarding-fields">
              <BusinessInfoFields
                value={businessInfo}
                onChange={setBusinessInfo}
                required={['rubro', 'descripcion']}
                disabled={saving}
                idPrefix="onboarding-business"
              />
            </div>

            {profile ? (
              <>
                <div className="settings-form onboarding-fields onboarding-subtitle">
                  <AssistantVoiceFields
                    value={voice}
                    onChange={setVoice}
                    disabled={saving}
                    idPrefix="onboarding-voice"
                  />
                </div>
              </>
            ) : null}

            {validationError ? (
              <p className="form-error" role="alert">
                {validationError}
              </p>
            ) : null}
            {stepError ? (
              <p className="form-error" role="alert">
                {stepError}
              </p>
            ) : null}

            <div className="onboarding-actions">
              <button
                type="button"
                className="btn btn-ink"
                disabled={saving}
                onClick={() => void handleStep1Next()}
              >
                {saving ? 'Guardando…' : 'Siguiente'}
              </button>
            </div>
          </section>
        ) : null}

        {!finished && uiStep === 2 ? (
          <section className="card onboarding-card">
            <p className="eyebrow">Paso 2</p>
            <h1 className="h3">{STEP_TITLES[1]}</h1>
            <p className="muted">
              Fijate si responde bien con los datos que cargaste. Si algo no te convence, corregilo.
            </p>

            {profile ? (
              <SimulateAgentChat
                profileId={profile.id}
                suggestions={suggestions}
                autoFocus
              />
            ) : (
              <p className="muted" role="status">
                Todavía no tenés un asistente configurado.{' '}
                <Link to="/configuracion?tab=agents" className="link-underline">
                  Creá uno en Configuración → Asistentes de IA
                </Link>
                .
              </p>
            )}

            {stepError ? (
              <p className="form-error" role="alert">
                {stepError}
              </p>
            ) : null}

            <div className="onboarding-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={saving}
                onClick={() => {
                  setStepError(null)
                  setUiStep(1)
                }}
              >
                Corregir mis datos
              </button>
              <button
                type="button"
                className="btn btn-ink"
                disabled={saving}
                onClick={() => void handleStep2Next()}
              >
                {saving ? 'Guardando…' : 'Siguiente'}
              </button>
            </div>
          </section>
        ) : null}

        {!finished && uiStep === 3 ? (
          <section className="card onboarding-card">
            <p className="eyebrow">Paso 3</p>
            <h1 className="h3">{STEP_TITLES[2]}</h1>
            <p className="muted">
              Elegí por dónde te escriben tus clientes. Tu asistente empieza a responder apenas lo
              conectes.
            </p>

            <div className="onboarding-channel-picks" role="group" aria-label="Canales">
              <button
                type="button"
                className={
                  channelChoice === 'whatsapp'
                    ? 'onboarding-channel-pick is-selected'
                    : 'onboarding-channel-pick'
                }
                aria-pressed={channelChoice === 'whatsapp'}
                onClick={() => setChannelChoice('whatsapp')}
              >
                <span className="onboarding-channel-pick-title">WhatsApp</span>
                <span className="tag tag-mint">Recomendado</span>
              </button>
              <button
                type="button"
                className={
                  channelChoice === 'webchat'
                    ? 'onboarding-channel-pick is-selected'
                    : 'onboarding-channel-pick'
                }
                aria-pressed={channelChoice === 'webchat'}
                onClick={() => setChannelChoice('webchat')}
              >
                <span className="onboarding-channel-pick-title">Chat en tu sitio web</span>
              </button>
            </div>

            {channelChoice === 'whatsapp' ? (
              <div className="onboarding-channel-panel">
                <WhatsAppSettings
                  channel={whatsappChannel}
                  onChannelUpdate={handleChannelUpdate}
                />
              </div>
            ) : null}
            {channelChoice === 'webchat' ? (
              <div className="onboarding-channel-panel">
                <WebChatSettings
                  channel={webChatChannel}
                  onChannelUpdate={handleChannelUpdate}
                />
              </div>
            ) : null}

            <p className="muted onboarding-note">
              ¿Usás email o Telegram? Los conectás después en Configuración → Canales.
            </p>

            {stepError ? (
              <p className="form-error" role="alert">
                {stepError}
              </p>
            ) : null}

            <div className="onboarding-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={saving}
                onClick={() => {
                  setStepError(null)
                  setUiStep(2)
                }}
              >
                Atrás
              </button>
              <button
                type="button"
                className="btn btn-ink"
                disabled={saving}
                onClick={() => void handleFinish()}
              >
                {saving
                  ? 'Guardando…'
                  : hasConnectedChannel
                    ? 'Terminar'
                    : 'Lo hago después'}
              </button>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  )
}
