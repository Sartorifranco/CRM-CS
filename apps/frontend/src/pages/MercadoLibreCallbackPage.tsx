import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ApiError, connectMercadoLibre } from '../lib/api.ts'

/**
 * A esta página vuelve Mercado Libre después de autorizar, cuando el panel está en https.
 * La cuenta pendiente se encuentra por el `state` de la dirección.
 */
export function MercadoLibreCallbackPage() {
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    const params = new URLSearchParams(window.location.search)
    if (params.get('error')) {
      setResult({ ok: false, text: 'No se autorizó la cuenta en Mercado Libre.' })
      return
    }
    connectMercadoLibre(window.location.href)
      .then((data) => setResult({ ok: true, text: `Listo: la cuenta ${data.nickname} quedó conectada.` }))
      .catch((caught: unknown) =>
        setResult({
          ok: false,
          text: caught instanceof ApiError ? caught.message : 'No se pudo conectar la cuenta.',
        }),
      )
  }, [])

  return (
    <div className="page-enter">
      <div className="card settings-section">
        <h1 className="h2">Mercado Libre</h1>
        {result ? (
          <p className={result.ok ? 'form-success' : 'form-error'} role="status">
            {result.text}
          </p>
        ) : (
          <p className="muted">Conectando la cuenta…</p>
        )}
        <Link to="/configuracion?tab=channels" className="btn btn-ink">
          Volver a Canales
        </Link>
      </div>
    </div>
  )
}
