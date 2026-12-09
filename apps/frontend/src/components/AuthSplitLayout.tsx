import type { ReactNode } from 'react'
import { ChannelIcon } from './ChannelIcon.tsx'
import { KoraMark } from './KoraMark.tsx'

export function AuthSplitLayout({ children }: { children: ReactNode }) {
  return (
    <main className="login">
      <section className="login-art" aria-label="Presentación">
        <div className="login-brand">
          <KoraMark size={34} tone="cream" />
          <span className="brand-word">kora</span>
        </div>
        <div className="phone" aria-hidden="true">
          <div className="ph-head">
            <ChannelIcon channel="whatsapp" /> WhatsApp · Kora IA
          </div>
          <div className="ph-msgs">
            <div className="b in">Hola, ¿tienen turno el jueves a la mañana?</div>
            <div className="b out">¡Hola! Tengo 9:30 y 11:00. ¿Cuál preferís?</div>
            <div className="b in">A las 11. Soy Laura Pérez.</div>
            <div className="sys">✓ Turno registrado en la agenda</div>
            <div className="b out">Listo, Laura: jueves 11:00 confirmado.</div>
          </div>
        </div>
        <div className="float-chip" aria-hidden="true">
          ⚡ <b>3 conversaciones</b> resueltas por la IA en el último minuto
        </div>
        <div className="login-pitch">
          <div className="eyebrow">Asistentes de IA para tu atención</div>
          <h2 className="display">
            Atendé todo.
            <br />
            Desde un lugar.
          </h2>
          <p>
            WhatsApp, email, Telegram y tu chat web, con una IA que resuelve y un equipo que toma el
            control cuando hace falta.
          </p>
        </div>
      </section>
      <section className="login-form">
        <div className="form-box">{children}</div>
      </section>
    </main>
  )
}
