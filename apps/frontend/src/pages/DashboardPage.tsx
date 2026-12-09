import { useEffect, useState } from 'react'
import { format, formatDistanceToNowStrict, isSameDay, parseISO } from 'date-fns'
import { es } from 'date-fns/locale'
import { Link } from 'react-router-dom'
import { CHANNEL_LABEL, ChannelIcon } from '../components/ChannelIcon.tsx'
import { ConversationChart } from '../components/ConversationChart.tsx'
import { InitialsAvatar } from '../components/InitialsAvatar.tsx'
import { ListSkeleton } from '../components/Skeleton.tsx'
import { useAuth } from '../context/AuthContext.tsx'
import { describeAuditAction } from '../lib/auditLabels.ts'
import { describeEscalationReason } from '../lib/escalationReason.ts'
import {
  ApiError,
  apiFetch,
  getAppointments,
  getAuditLog,
  getBillingStatus,
  getChannels,
  getMetricsSummary,
  getOnboarding,
  getPaymentIntegration,
  getPlatformStatus,
  getTasks,
  updateTask,
  type Appointment,
  type AuditLogEntry,
  type BillingStatus,
  type Channel,
  type FollowUpTask,
  type MetricsSummary,
  type OnboardingState,
} from '../lib/api.ts'
import { contactDisplayName } from '../lib/contactLabel.ts'
import { messagePreview } from '../lib/messageType.ts'
import { dismissSetup, isSetupDismissed } from '../lib/setupFlags.ts'
import { useCountUp } from '../lib/useCountUp.ts'
import { type Conversation } from './InboxPage.tsx'

const ATTENTION_PREVIEW = 5
const ACTIVITY_PREVIEW = 5
const DAY_MS = 24 * 60 * 60 * 1000

type PeriodDays = 1 | 7 | 30

const PERIODS: { days: PeriodDays; label: string }[] = [
  { days: 1, label: 'Hoy' },
  { days: 7, label: '7 días' },
  { days: 30, label: '30 días' },
]

const CHANNEL_STATUS: Record<Channel['status'], string> = {
  connected: 'Conectado',
  disconnected: 'Desconectado',
  pending_qr: 'Esperando QR',
  error: 'Error',
}

const moneyFormat = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
})

interface TeamMember {
  id: string
  name: string
  email: string
  role: 'admin' | 'agent'
}

interface SetupStep {
  id: string
  label: string
  to: string
  done: boolean
}

function errorMessage(caught: unknown, fallback: string): string {
  return caught instanceof ApiError ? caught.message : fallback
}

function greetingFor(date: Date): string {
  const hour = date.getHours()
  if (hour >= 5 && hour < 12) {
    return 'Buen día'
  }
  if (hour >= 12 && hour < 20) {
    return 'Buenas tardes'
  }
  return 'Buenas noches'
}

function formatMoney(cents: number): string {
  return moneyFormat.format(cents / 100)
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  if (total < 60) {
    return `${total} s`
  }
  const minutes = Math.floor(total / 60)
  if (minutes < 60) {
    return `${minutes} min`
  }
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

function percentLabel(part: number, total: number): string {
  if (total <= 0) {
    return 'Sin conversaciones nuevas'
  }
  return `${Math.round((part / total) * 100)}% de las nuevas`
}

function whenLabel(createdAt: string): string {
  const date = parseISO(createdAt)
  if (Number.isNaN(date.getTime())) {
    return createdAt
  }
  return `hace ${formatDistanceToNowStrict(date, { locale: es })}`
}

function messageTime(value: string | null): number {
  if (!value) {
    return 0
  }
  const time = new Date(value).getTime()
  return Number.isNaN(time) ? 0 : time
}

function contactLabel(conversation: Conversation): string {
  return contactDisplayName(conversation.contact, conversation.channelType)
}

function startOfDay(date: Date): Date {
  const next = new Date(date)
  next.setHours(0, 0, 0, 0)
  return next
}

function trialDaysLeft(status: BillingStatus, now: number): number | null {
  let soonest: number | null = null
  for (const product of status.products) {
    if (product.status !== 'trialing' || product.billingExempt || !product.trialEndsAt) {
      continue
    }
    const ends = new Date(product.trialEndsAt).getTime()
    if (!Number.isFinite(ends) || ends < now) {
      continue
    }
    const days = Math.ceil((ends - now) / DAY_MS)
    if (days <= 3 && (soonest === null || days < soonest)) {
      soonest = days
    }
  }
  return soonest
}

function channelIsDown(channel: Channel): boolean {
  return channel.status === 'error' || channel.status === 'disconnected'
}

function waitingReason(conversation: Conversation): string {
  return (
    describeEscalationReason(conversation.escalationReason) ||
    messagePreview(conversation.lastMessagePreview, conversation.lastMessageType) ||
    'Sin mensajes todavía'
  )
}

function isTaskForToday(task: FollowUpTask, now: Date): boolean {
  const due = new Date(task.dueAt)
  if (Number.isNaN(due.getTime())) {
    return false
  }
  const end = startOfDay(now)
  end.setDate(end.getDate() + 1)
  return due.getTime() < end.getTime()
}

function appointmentWhen(appointment: Appointment, now: Date): string {
  const when = parseISO(appointment.scheduledAt)
  if (Number.isNaN(when.getTime())) {
    return appointment.scheduledAt
  }
  const clock = format(when, 'HH:mm')
  if (isSameDay(when, now)) {
    return `Hoy · ${clock}`
  }
  const tomorrow = new Date(now)
  tomorrow.setDate(tomorrow.getDate() + 1)
  if (isSameDay(when, tomorrow)) {
    return `Mañana · ${clock}`
  }
  return format(when, "d MMM · HH:mm", { locale: es })
}

/** Las derivadas y las mías en las que el último mensaje es del cliente: lo ya contestado no espera. */
function mergeWaiting(needsHuman: Conversation[], mine: Conversation[]): Conversation[] {
  const byId = new Map<string, Conversation>()
  for (const conversation of needsHuman) {
    byId.set(conversation.id, conversation)
  }
  for (const conversation of mine) {
    if (conversation.status !== 'closed' && conversation.lastMessageDirection !== 'out') {
      byId.set(conversation.id, conversation)
    }
  }
  // Primero quien espera hace más tiempo.
  return [...byId.values()].sort((a, b) => messageTime(a.lastMessageAt) - messageTime(b.lastMessageAt))
}

/** "12 % más que los 7 días anteriores". Sin base de comparación no dice nada. */
function Comparison({
  current,
  previous,
  days,
  lowerIsBetter = false,
  loading,
  fallback,
}: {
  current: number | null | undefined
  previous: number | null | undefined
  days: PeriodDays
  lowerIsBetter?: boolean
  loading: boolean
  fallback: string
}) {
  if (loading) {
    return <div className="delta"><span className="skeleton skeleton-line skeleton-line-short" /></div>
  }
  if (current === null || current === undefined || !previous) {
    return <div className="delta neutral">{fallback}</div>
  }
  const than = days === 1 ? 'que ayer a esta hora' : `que los ${days} días anteriores`
  const change = Math.round(((current - previous) / previous) * 100)
  if (change === 0) {
    return <div className="delta neutral">Igual {than}</div>
  }
  const better = lowerIsBetter ? change < 0 : change > 0
  const words = lowerIsBetter ? (change < 0 ? 'más rápido' : 'más lento') : change > 0 ? 'más' : 'menos'
  return (
    <div className={better ? 'delta' : 'delta bad'}>
      {Math.abs(change)} % {words} {than}
    </div>
  )
}

function StatNumber({ value, loading }: { value: number; loading: boolean }) {
  const shown = useCountUp(value, !loading, 700)
  if (loading) {
    return <span className="skeleton skeleton-stat" />
  }
  return <>{shown}</>
}

function MoneyValue({ cents, loading }: { cents: number; loading: boolean }) {
  const shown = useCountUp(cents, !loading, 700)
  if (loading) {
    return <span className="skeleton skeleton-stat" />
  }
  return <>{formatMoney(shown)}</>
}

function DurationValue({ seconds, loading }: { seconds: number | null; loading: boolean }) {
  const shown = useCountUp(seconds ?? 0, !loading && seconds !== null, 700)
  if (loading) {
    return <span className="skeleton skeleton-stat" />
  }
  if (seconds === null) {
    return <>—</>
  }
  return <>{formatDuration(shown)}</>
}

export function DashboardPage() {
  const { userId } = useAuth()
  const [now] = useState(() => new Date())
  const [days, setDays] = useState<PeriodDays>(7)
  const [metrics, setMetrics] = useState<MetricsSummary | null>(null)
  const [metricsLoading, setMetricsLoading] = useState(true)
  const [metricsError, setMetricsError] = useState<string | null>(null)
  const [name, setName] = useState<string | null>(null)
  const [team, setTeam] = useState<TeamMember[] | null>(null)
  const [channels, setChannels] = useState<Channel[] | null>(null)
  const [channelsError, setChannelsError] = useState<string | null>(null)
  const [billing, setBilling] = useState<BillingStatus | null>(null)
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null)
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null)
  const [paymentIntegrationConfigured, setPaymentIntegrationConfigured] = useState<boolean | null>(null)
  const [waiting, setWaiting] = useState<Conversation[]>([])
  const [waitingError, setWaitingError] = useState<string | null>(null)
  const [tasks, setTasks] = useState<FollowUpTask[]>([])
  const [tasksError, setTasksError] = useState<string | null>(null)
  const [completingTaskId, setCompletingTaskId] = useState<string | null>(null)
  const [appointments, setAppointments] = useState<Appointment[]>([])
  const [appointmentsError, setAppointmentsError] = useState<string | null>(null)
  const [activity, setActivity] = useState<AuditLogEntry[]>([])
  const [activityError, setActivityError] = useState<string | null>(null)
  const [loadingLists, setLoadingLists] = useState(true)
  const [setupDismissed, setSetupDismissed] = useState(false)

  useEffect(() => {
    if (!userId) {
      return
    }
    setSetupDismissed(isSetupDismissed(userId))
  }, [userId])

  useEffect(() => {
    let cancelled = false
    setMetricsLoading(true)
    setMetricsError(null)
    getMetricsSummary(days)
      .then((data) => {
        if (!cancelled) {
          setMetrics(data)
          setMetricsError(null)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setMetrics(null)
          setMetricsError(errorMessage(caught, 'No se pudieron cargar las métricas.'))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setMetricsLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [days])

  useEffect(() => {
    let cancelled = false
    const todayStart = startOfDay(now)
    const dayAfterTomorrow = new Date(todayStart.getTime() + 2 * DAY_MS)

    Promise.allSettled([
      apiFetch<TeamMember[]>('/team'),
      getChannels(),
      getBillingStatus(),
      getPlatformStatus(),
      getOnboarding(),
      getPaymentIntegration(),
      apiFetch<Conversation[]>('/conversations?status=needs_human'),
      apiFetch<Conversation[]>('/conversations?assignedToMe=true'),
      getTasks({ status: 'pending', assignedToMe: true }),
      getAppointments({
        status: 'scheduled',
        from: todayStart.toISOString(),
        to: new Date(dayAfterTomorrow.getTime() - 1).toISOString(),
      }),
      getAuditLog({ limit: ACTIVITY_PREVIEW }),
    ]).then((results) => {
      if (cancelled) {
        return
      }
      const [
        teamResult,
        channelResult,
        billingResult,
        platformResult,
        onboardingResult,
        paymentIntegrationResult,
        needsHumanResult,
        mineResult,
        taskResult,
        appointmentResult,
        activityResult,
      ] = results

      if (teamResult.status === 'fulfilled') {
        setTeam(teamResult.value)
        const member = userId ? teamResult.value.find((item) => item.id === userId) : undefined
        setName(member?.name?.trim() || null)
      } else {
        setTeam(null)
      }

      if (channelResult.status === 'fulfilled') {
        setChannels(channelResult.value)
        setChannelsError(null)
      } else {
        setChannels(null)
        setChannelsError(errorMessage(channelResult.reason, 'No se pudieron cargar los canales.'))
      }
      setBilling(billingResult.status === 'fulfilled' ? billingResult.value : null)
      setAiConfigured(platformResult.status === 'fulfilled' ? platformResult.value.aiConfigured : null)

      // Sin CRM activo (402) o con error, no hay tarjeta de onboarding y se muestra la checklist.
      setOnboarding(onboardingResult.status === 'fulfilled' ? onboardingResult.value : null)
      setPaymentIntegrationConfigured(
        paymentIntegrationResult.status === 'fulfilled' && paymentIntegrationResult.value.configured,
      )

      if (needsHumanResult.status === 'fulfilled' && mineResult.status === 'fulfilled') {
        setWaiting(mergeWaiting(needsHumanResult.value, mineResult.value))
        setWaitingError(null)
      } else {
        const failed = needsHumanResult.status === 'rejected' ? needsHumanResult : mineResult
        setWaiting([])
        setWaitingError(
          errorMessage(
            failed.status === 'rejected' ? failed.reason : null,
            'No se pudieron cargar las conversaciones.',
          ),
        )
      }

      if (taskResult.status === 'fulfilled') {
        setTasks(taskResult.value.filter((task) => isTaskForToday(task, now)))
        setTasksError(null)
      } else {
        setTasksError(errorMessage(taskResult.reason, 'No se pudieron cargar las tareas.'))
      }

      if (appointmentResult.status === 'fulfilled') {
        setAppointments(appointmentResult.value)
        setAppointmentsError(null)
      } else {
        setAppointmentsError(
          errorMessage(appointmentResult.reason, 'No se pudieron cargar los turnos.'),
        )
      }

      if (activityResult.status === 'fulfilled') {
        setActivity(activityResult.value)
        setActivityError(null)
      } else {
        setActivityError(errorMessage(activityResult.reason, 'No se pudo cargar la actividad.'))
      }

      setLoadingLists(false)
    })

    return () => {
      cancelled = true
    }
  }, [now, userId])

  async function completeTask(taskId: string) {
    setCompletingTaskId(taskId)
    setTasksError(null)
    try {
      await updateTask(taskId, { status: 'done' })
      setTasks((current) => current.filter((task) => task.id !== taskId))
    } catch (caught) {
      setTasksError(errorMessage(caught, 'No se pudo completar la tarea.'))
    } finally {
      setCompletingTaskId(null)
    }
  }

  const greeting = greetingFor(now)
  const todayLabel = format(now, "EEEE d 'de' MMMM", { locale: es })
  const headline = name ? `${greeting}, ${name}` : greeting
  const conversations = metrics?.conversations
  const trialDays = billing ? trialDaysLeft(billing, now.getTime()) : null
  const downChannels = (channels ?? []).filter(channelIsDown)
  const hasConnectedChannel = (channels ?? []).some((channel) => channel.status === 'connected')
  const setupSteps: SetupStep[] = [
    ...(hasConnectedChannel
      ? []
      : [
          {
            id: 'channel',
            label: 'Conectar un canal',
            to: '/configuracion?tab=channels',
            done: false,
          },
        ]),
    {
      id: 'team',
      label: 'Invitar a alguien del equipo',
      to: '/configuracion?tab=team',
      done: (team?.length ?? 0) > 1,
    },
    {
      id: 'webchat',
      label: 'Instalar el chat web',
      to: '/configuracion?tab=channels',
      done: (channels ?? []).some((channel) => channel.type === 'webchat' && channel.status === 'connected'),
    },
    {
      id: 'payment_integration',
      label: 'Conectar Mercado Pago para mandar links de pago',
      to: '/configuracion?tab=integrations',
      done: paymentIntegrationConfigured === true,
    },
  ]
  const setupReady = channels !== null && team !== null && paymentIntegrationConfigured !== null
  const setupPending = setupSteps.some((step) => !step.done)
  const showOptionalChecklist = Boolean(userId) && setupReady && !setupDismissed && setupPending
  const setupDone = setupSteps.filter((step) => step.done).length
  const recentWaiting = waiting.slice(0, ATTENTION_PREVIEW)

  return (
    <div className="dashboard page-enter">
      <div className="hero-row">
        <div>
          <div className="eyebrow">{todayLabel}</div>
          <h1 className="h1">{headline}</h1>
        </div>
        <div className="period-switch" role="group" aria-label="Período">
          {PERIODS.map((period) => (
            <button
              key={period.days}
              type="button"
              aria-pressed={days === period.days}
              onClick={() => setDays(period.days)}
            >
              {period.label}
            </button>
          ))}
        </div>
      </div>

      {aiConfigured === false || downChannels.length > 0 || trialDays !== null ? (
        <ul className="dash-notices">
          {aiConfigured === false ? (
            <li className="dash-notice">
              <span>La IA todavía no está conectada: todas las conversaciones pasan a tu equipo.</span>
              <Link to="/configuracion?tab=agents">Asistentes de IA</Link>
            </li>
          ) : null}
          {downChannels.map((channel) => (
            <li key={channel.id} className="dash-notice">
              <span>
                {channel.status === 'error'
                  ? `${CHANNEL_LABEL[channel.type]} está en error.`
                  : `${CHANNEL_LABEL[channel.type]} se desconectó.`}
              </span>
              <Link to="/configuracion?tab=channels" className="btn btn-ghost btn-sm">
                Reconectar
              </Link>
            </li>
          ))}
          {trialDays !== null ? (
            <li className="dash-notice">
              <span>
                {trialDays <= 0
                  ? 'Tu prueba vence hoy.'
                  : trialDays === 1
                    ? 'Tu prueba vence en 1 día.'
                    : `Tu prueba vence en ${trialDays} días.`}
              </span>
              <Link to="/configuracion?tab=billing" className="btn btn-ink btn-sm">
                Elegir plan
              </Link>
            </li>
          ) : null}
        </ul>
      ) : null}

      {onboarding !== null && onboarding.status === 'pending' && onboarding.canEdit ? (
        <section className="card setup-card" aria-labelledby="onboarding-title">
          <div className="card-head">
            <div>
              <div className="eyebrow">Primeros pasos</div>
              <h2 id="onboarding-title" className="h2 card-title">
                Configurá tu asistente en 3 pasos
              </h2>
            </div>
          </div>
          <p className="muted">
            Vas por el paso {onboarding.step} de 3. Te faltan unos minutos para que empiece a responder.
          </p>
          <Link to="/bienvenida" className="btn btn-ink onboarding-resume">
            Continuar
          </Link>
        </section>
      ) : onboarding?.status === 'pending' ? null : showOptionalChecklist ? (
        <section className="card setup-card" aria-labelledby="setup-title">
          <div className="card-head">
            <div>
              <div className="eyebrow">
                Para sacarle más provecho · {setupDone} de {setupSteps.length}
              </div>
              <h2 id="setup-title" className="h2 card-title">
                Configuración opcional
              </h2>
            </div>
            <button
              type="button"
              className="setup-dismiss"
              aria-label="Ocultar configuración opcional"
              onClick={() => {
                if (userId) {
                  dismissSetup(userId)
                }
                setSetupDismissed(true)
              }}
            >
              ×
            </button>
          </div>
          <ul className="setup-list">
            {setupSteps.map((step) => (
              <li key={step.id} className={step.done ? 'is-done' : undefined}>
                <Link to={step.to}>
                  <span className="setup-mark" aria-hidden="true">
                    {step.done ? '✓' : ''}
                  </span>
                  <span>{step.label}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="card" aria-labelledby="dashboard-attention-title">
        <div className="card-head">
          <div>
            <div className="eyebrow">Para atender ahora</div>
            <h2 id="dashboard-attention-title" className="h2 card-title">
              Te están esperando
            </h2>
          </div>
          <Link to="/bandeja" className="link-underline card-link">
            Ver todas ↗
          </Link>
        </div>
        {loadingLists ? <ListSkeleton rows={3} /> : null}
        {!loadingLists && waitingError ? (
          <p className="form-error" role="alert">
            {waitingError}
          </p>
        ) : null}
        {!loadingLists && !waitingError && recentWaiting.length === 0 ? (
          <p className="muted">Nadie está esperando. Cuando alguien necesite a una persona, aparece acá.</p>
        ) : null}
        {recentWaiting.length > 0 ? (
          <ul className="attention-list">
            {recentWaiting.map((conversation) => (
              <li key={conversation.id}>
                <Link className="att" to={`/bandeja?conversation=${conversation.id}`}>
                  <span className="av-wrap">
                    <InitialsAvatar name={contactLabel(conversation)} seed={conversation.contact.id} />
                    <ChannelIcon channel={conversation.channelType} />
                  </span>
                  <span className="att-text">
                    <span className="who">{contactLabel(conversation)}</span>
                    <span className="prev">{waitingReason(conversation)}</span>
                  </span>
                  {conversation.lastMessageAt ? (
                    <span className="when">{whenLabel(conversation.lastMessageAt)}</span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {metricsError ? (
        <p className="form-error" role="alert">
          {metricsError}
        </p>
      ) : (
          <section className="stats" aria-label="Resumen del período">
            <Link to="/bandeja" className="stat">
              <div className="eyebrow">Consultas nuevas</div>
              <div className="value num">
                <StatNumber value={conversations?.new ?? 0} loading={metricsLoading} />
              </div>
              <Comparison
                current={conversations?.new}
                previous={metrics?.previous?.new}
                days={days}
                loading={metricsLoading}
                fallback="En el período elegido"
              />
            </Link>
            <div className="stat" title="La IA contestó, no hizo falta una persona y el cliente no quedó esperando.">
              <div className="eyebrow">Atendidas solo por la IA</div>
              <div className="value num">
                <StatNumber value={conversations?.resolvedByAi ?? 0} loading={metricsLoading} />
              </div>
              <div className="delta neutral">
                {metricsLoading ? (
                  <span className="skeleton skeleton-line skeleton-line-short" />
                ) : (
                  percentLabel(conversations?.resolvedByAi ?? 0, conversations?.new ?? 0)
                )}
              </div>
            </div>
            <div className="stat" title="Tiempo habitual (mediana) desde que la IA pasa el chat hasta que contesta una persona.">
              <div className="eyebrow">Tu equipo contesta en</div>
              <div className="value num value-duration">
                <DurationValue
                  seconds={conversations?.teamResponseSeconds ?? null}
                  loading={metricsLoading}
                />
              </div>
              <Comparison
                current={conversations?.teamResponseSeconds}
                previous={metrics?.previous?.teamResponseSeconds}
                days={days}
                lowerIsBetter
                loading={metricsLoading}
                fallback={
                  (conversations?.teamResponseSeconds ?? null) === null
                    ? 'Nadie tuvo que intervenir'
                    : 'Desde que la IA les pasa el chat'
                }
              />
            </div>
            <Link to="/pipeline" className="stat">
              <div className="eyebrow">Ventas ganadas</div>
              <div className="value num value-money">
                <MoneyValue cents={metrics?.pipeline.wonValue ?? 0} loading={metricsLoading} />
              </div>
              <Comparison
                current={metrics?.pipeline.wonValue}
                previous={metrics?.previous?.wonValue}
                days={days}
                loading={metricsLoading}
                fallback={`${formatMoney(metrics?.pipeline.openValue ?? 0)} por cerrar`}
              />
            </Link>
          </section>
      )}

      {metricsError ? null : (
        <section className="card" aria-labelledby="chart-title">
          <div className="card-head">
            <div>
              <div className="eyebrow">Volumen</div>
              <h2 id="chart-title" className="h2 card-title">
                Conversaciones por día
              </h2>
            </div>
          </div>
          {metricsLoading ? <ListSkeleton rows={3} /> : null}
          {!metricsLoading && metrics ? <ConversationChart days={metrics.byDay} /> : null}
        </section>
      )}

      <div className="grid-2 dash-columns">
        <div className="dash-stack">

          <section className="card" aria-labelledby="dashboard-tasks-title">
            <div className="card-head">
              <div>
                <div className="eyebrow">Seguimiento</div>
                <h2 id="dashboard-tasks-title" className="h2 card-title">
                  Mis tareas de hoy
                </h2>
              </div>
              <Link to="/tareas" className="link-underline card-link">
                Ver todas ↗
              </Link>
            </div>
            {loadingLists ? <ListSkeleton rows={2} /> : null}
            {!loadingLists && tasksError ? (
              <p className="form-error" role="alert">
                {tasksError}
              </p>
            ) : null}
            {!loadingLists && !tasksError && tasks.length === 0 ? (
              <p className="muted">No tenés tareas vencidas ni para hoy.</p>
            ) : null}
            {tasks.length > 0 ? (
              <ul className="task-list">
                {tasks.map((task) => {
                  const overdue = new Date(task.dueAt).getTime() < startOfDay(now).getTime()
                  return (
                    <li key={task.id} className={overdue ? 'is-overdue' : undefined}>
                      <button
                        type="button"
                        className="task-check"
                        aria-label={`Completar ${task.title}`}
                        disabled={completingTaskId === task.id}
                        onClick={() => {
                          void completeTask(task.id)
                        }}
                      />
                      <span>
                        <span className="task-title">{task.title}</span>
                        <span className="muted">
                          {overdue ? 'Vencida' : 'Hoy'} · {format(parseISO(task.dueAt), 'HH:mm')}
                        </span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </section>

          <section className="card" aria-labelledby="dashboard-activity-title">
            <div className="card-head">
              <div>
                <div className="eyebrow">Historial</div>
                <h2 id="dashboard-activity-title" className="h2 card-title">
                  Actividad reciente
                </h2>
              </div>
              <Link to="/actividad" className="link-underline card-link">
                Ver todo ↗
              </Link>
            </div>
            {loadingLists ? <ListSkeleton rows={3} /> : null}
            {!loadingLists && activityError ? (
              <p className="form-error" role="alert">
                {activityError}
              </p>
            ) : null}
            {!loadingLists && !activityError && activity.length === 0 ? (
              <p className="muted">Todavía no hay actividad.</p>
            ) : null}
            {activity.length > 0 ? (
              <ul className="activity-feed">
                {activity.map((entry) => {
                  const actor = entry.actor?.name?.trim() || 'Sistema'
                  return (
                    <li key={entry.id}>
                      <b>{actor}</b> {describeAuditAction(entry.action, entry.metadata)}{' '}
                      <span className="muted">· {whenLabel(entry.createdAt)}</span>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </section>
        </div>

        <div className="dash-stack">
          <section className="card" aria-labelledby="dashboard-appointments-title">
            <div className="card-head">
              <div>
                <div className="eyebrow">Agenda</div>
                <h2 id="dashboard-appointments-title" className="h2 card-title">
                  Próximos turnos
                </h2>
              </div>
              <Link to="/turnos" className="link-underline card-link">
                Ver todos ↗
              </Link>
            </div>
            {loadingLists ? <ListSkeleton rows={2} /> : null}
            {!loadingLists && appointmentsError ? (
              <p className="form-error" role="alert">
                {appointmentsError}
              </p>
            ) : null}
            {!loadingLists && !appointmentsError && appointments.length === 0 ? (
              <p className="muted">No hay turnos para hoy ni mañana.</p>
            ) : null}
            {appointments.length > 0 ? (
              <ul className="plain-list dash-appointments">
                {appointments.map((appointment) => (
                  <li key={appointment.id}>
                    <b>{appointment.title}</b>
                    <span className="muted">
                      {contactDisplayName(appointment.contact, appointment.contact.channelType)} ·{' '}
                      {appointmentWhen(appointment, now)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>

          <section className="card" aria-labelledby="dashboard-channels-title">
            <div className="card-head">
              <div>
                <div className="eyebrow">Conexiones</div>
                <h2 id="dashboard-channels-title" className="h2 card-title">
                  Canales
                </h2>
              </div>
              <Link to="/configuracion?tab=channels" className="link-underline card-link">
                Configurar ↗
              </Link>
            </div>
            {loadingLists ? <ListSkeleton rows={2} /> : null}
            {!loadingLists && channelsError ? (
              <p className="form-error" role="alert">
                {channelsError}
              </p>
            ) : null}
            {!loadingLists && !channelsError && channels && channels.length === 0 ? (
              <p className="muted">Todavía no conectaste ningún canal.</p>
            ) : null}
            {channels && channels.length > 0 ? (
              <ul className="channel-status-list">
                {channels.map((channel) => (
                  <li key={channel.id}>
                    <ChannelIcon channel={channel.type} />
                    <span>{CHANNEL_LABEL[channel.type]}</span>
                    <span className={channelIsDown(channel) ? 'delta bad' : 'muted'}>
                      {CHANNEL_STATUS[channel.status]}
                    </span>
                    {channelIsDown(channel) ? (
                      <Link to="/configuracion?tab=channels">Reconectar</Link>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        </div>
      </div>
    </div>
  )
}
