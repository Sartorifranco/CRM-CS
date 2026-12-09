import { useEffect, useState, type FormEvent } from 'react'
import {
  ApiError,
  getPaymentIntegration,
  savePaymentIntegration,
  type PaymentIntegrationStatus,
} from '../lib/api.ts'

const MERCADO_PAGO_CREDENTIALS_URL = 'https://www.mercadopago.com.ar/developers/panel/app'

export function PaymentIntegrationSettings() {
  const [status, setStatus] = useState<PaymentIntegrationStatus | null>(null)
  const [accessToken, setAccessToken] = useState('')
  const [isLoading, setIsLoading] = useState(true)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    getPaymentIntegration()
      .then((data) => {
        if (!cancelled) {
          setStatus(data)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(
            caught instanceof ApiError ? caught.message : 'No se pudo cargar la integración de pagos.',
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
    setError(null)
    setSuccess(null)
    const token = accessToken.trim()
    if (!token) {
      setError('Pegá el access token de Mercado Pago.')
      return
    }
    setIsSaving(true)
    try {
      setStatus(await savePaymentIntegration(token))
      setAccessToken('')
      setSuccess('Token guardado.')
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo guardar el token.')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div className="card settings-section">
      <h3 className="h3">Mercado Pago</h3>
      <p className="muted">
        Con tu access token, la IA puede generar links de pago de Checkout Pro cuando un cliente
        quiere pagar. Mercado Pago solo cobra comisión si se concreta un pago real. Podés generar
        el token desde{' '}
        <a href={MERCADO_PAGO_CREDENTIALS_URL} target="_blank" rel="noreferrer">
          tu cuenta de Mercado Pago (Tus integraciones → Credenciales)
        </a>
        .
      </p>

      {isLoading ? (
        <p className="muted">Cargando…</p>
      ) : (
        <span className={status?.configured ? 'tag tag-sage' : 'tag tag-neutral'}>
          {status?.configured
            ? `Configurado (…${status.last4})`
            : 'Sin configurar'}
        </span>
      )}

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {success ? (
        <p className="form-success" role="status">
          {success}
        </p>
      ) : null}

      <form className="settings-form" onSubmit={(event) => void handleSubmit(event)}>
        <label htmlFor="payment-access-token">
          {status?.configured ? 'Reemplazar access token' : 'Access token'}
        </label>
        <input
          id="payment-access-token"
          type="password"
          autoComplete="off"
          value={accessToken}
          onChange={(event) => setAccessToken(event.target.value)}
          placeholder="APP_USR-…"
          disabled={isSaving}
        />
        <button type="submit" className="btn btn-ink" disabled={isSaving || isLoading}>
          {isSaving ? 'Guardando…' : 'Guardar token'}
        </button>
        <p className="muted">Solo un administrador puede cambiarlo.</p>
      </form>
    </div>
  )
}
