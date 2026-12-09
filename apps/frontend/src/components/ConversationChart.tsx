import { format } from 'date-fns'
import { es } from 'date-fns/locale'
import type { MetricsDay } from '../lib/api.ts'

const CHANNELS = [
  { id: 'whatsapp', label: 'WhatsApp', color: '#25D366' },
  { id: 'email', label: 'Email', color: '#141410' },
  { id: 'telegram', label: 'Telegram', color: '#2AABEE' },
  { id: 'mercadolibre', label: 'Mercado Libre', color: '#E3C800' },
  { id: 'webchat', label: 'Chat web', color: '#3F4F2A' },
] as const

const MAX_BAR_WIDTH = 56
const CHART_HEIGHT = 220

function shortDate(value: string): string {
  const [year, month, day] = value.split('-').map(Number)
  if (!year || !month || !day) {
    return value
  }
  return format(new Date(year, month - 1, day), 'd MMM', { locale: es }).replace('.', '')
}

export function ConversationChart({ days }: { days: MetricsDay[] }) {
  // Con pocos días el dibujo es más angosto, así las fechas se leen en el celular.
  const viewWidth = days.length > 10 ? 640 : 420
  const padLeft = 4
  const padRight = 4
  const padTop = 22
  const padBottom = 26
  const gap = days.length > 16 ? 3 : 8
  const availableWidth = viewWidth - padLeft - padRight
  const naturalBarWidth =
    days.length > 0 ? (availableWidth - gap * Math.max(0, days.length - 1)) / days.length : 0
  const barWidth = Math.min(naturalBarWidth, MAX_BAR_WIDTH)
  const barsWidth = days.length > 0 ? days.length * barWidth + Math.max(0, days.length - 1) * gap : 0
  const contentWidth = Math.max(viewWidth, barsWidth + padLeft + padRight)
  const barsOffset = padLeft + Math.max(0, (contentWidth - padLeft - padRight - barsWidth) / 2)
  const innerHeight = CHART_HEIGHT - padTop - padBottom
  const max = Math.max(1, ...days.map((day) => day.total))
  const labelStep = days.length > 20 ? 5 : days.length > 10 ? 2 : 1
  const baseline = padTop + innerHeight

  if (days.length === 0 || days.every((day) => day.total === 0)) {
    return <p className="muted">Todavía no hay conversaciones en este período.</p>
  }

  return (
    <figure className="day-chart">
      <svg
        className="day-chart-svg"
        viewBox={`0 0 ${contentWidth} ${CHART_HEIGHT}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label="Conversaciones por día y canal"
      >
        <line
          x1={padLeft}
          y1={baseline}
          x2={contentWidth - padRight}
          y2={baseline}
          stroke="currentColor"
          strokeOpacity="0.18"
        />
        {days.map((day, index) => {
          const x = barsOffset + index * (barWidth + gap)
          let cursor = baseline
          const label = shortDate(day.date)
          return (
            <g key={day.date}>
              {index % labelStep === 0 ? (
                <text
                  x={x + barWidth / 2}
                  y={baseline + 18}
                  textAnchor="middle"
                  fontSize={days.length > 10 ? 16 : 13}
                  fill="currentColor"
                  opacity="0.7"
                >
                  {label}
                </text>
              ) : null}
              {day.total > 0 && days.length <= 10 ? (
                <text
                  x={x + barWidth / 2}
                  y={baseline - (day.total / max) * innerHeight - 6}
                  textAnchor="middle"
                  fontSize={days.length > 10 ? 16 : 13}
                  fill="currentColor"
                >
                  {day.total}
                </text>
              ) : null}
              {CHANNELS.map((channel) => {
                const value = day.byChannel[channel.id]
                const barHeight = (value / max) * innerHeight
                cursor -= barHeight
                if (barHeight <= 0) {
                  return null
                }
                return (
                  <rect
                    key={channel.id}
                    x={x}
                    y={cursor}
                    width={barWidth}
                    height={barHeight}
                    fill={channel.color}
                    rx={barWidth > 8 ? 2 : 0}
                  >
                    <title>{`${label} · ${channel.label}: ${value}`}</title>
                  </rect>
                )
              })}
            </g>
          )
        })}
      </svg>
      <ul className="chart-legend">
        {CHANNELS.map((channel) => (
          <li key={channel.id}>
            <span className="chart-swatch" style={{ background: channel.color }} />
            {channel.label}
          </li>
        ))}
      </ul>
    </figure>
  )
}
