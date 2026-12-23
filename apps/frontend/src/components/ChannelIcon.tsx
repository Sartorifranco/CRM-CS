export type ChannelKind = 'whatsapp' | 'email' | 'webchat' | 'telegram' | 'mercadolibre'

const CHANNEL_CLASS: Record<ChannelKind, string> = {
  whatsapp: 'ch-wa',
  telegram: 'ch-tg',
  email: 'ch-em',
  webchat: 'ch-web',
  mercadolibre: 'ch-ml',
}

export const CHANNEL_LABEL: Record<ChannelKind, string> = {
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  email: 'Email',
  webchat: 'Chat web',
  mercadolibre: 'Mercado Libre',
}

function Glyph({ channel }: { channel: ChannelKind }) {
  switch (channel) {
    case 'whatsapp':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 3a9 9 0 0 0-7.8 13.5L3 21l4.6-1.2A9 9 0 1 0 12 3z" />
        </svg>
      )
    case 'telegram':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M3 11l17-7-3 16-5-4-3 3v-5l9-8-11 7z" />
        </svg>
      )
    case 'email':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
          <rect x="3" y="6" width="18" height="12" rx="2" />
          <path d="M3 7l9 6 9-6" />
        </svg>
      )
    case 'mercadolibre':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
          <path d="M5 8h14l-1.2 11H6.2z" />
          <path d="M9 8V6.5a3 3 0 0 1 6 0V8" />
        </svg>
      )
    case 'webchat':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
          <circle cx="12" cy="12" r="8" />
          <path d="M4 12h16" />
        </svg>
      )
  }
}

/** Cuadradito de color con el ícono del canal (`.chan` del mockup). */
export function ChannelIcon({ channel }: { channel: ChannelKind }) {
  return (
    <span className={`chan ${CHANNEL_CLASS[channel]}`} title={CHANNEL_LABEL[channel]}>
      <Glyph channel={channel} />
    </span>
  )
}
