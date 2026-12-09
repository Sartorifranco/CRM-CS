import { useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { AuthSplitLayout } from '../components/AuthSplitLayout.tsx'
import { ApiError, requestPasswordReset } from '../lib/api.ts'

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setSuccess(false)
    setPending(true)
    try {
      await requestPasswordReset(email)
      setSuccess(true)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo enviar el enlace.')
    } finally {
      setPending(false)
    }
  }

  return (
    <AuthSplitLayout>
      <form onSubmit={onSubmit}>
        <div className="eyebrow">Recuperar acceso</div>
        <h1 className="h1">¿Olvidaste tu contraseña?</h1>
        <p className="muted form-intro">
          Ingresá tu email y te enviaremos un enlace para restablecerla.
        </p>
        <div className="fgroup">
          <label htmlFor="email">Email</label>
          <input
            id="email"
            className={error ? 'input input-error' : 'input'}
            name="email"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="vos@tuempresa.com"
            autoComplete="email"
            required
            disabled={pending || success}
          />
        </div>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        {success ? (
          <p className="form-success">
            Si el email existe, te enviamos un enlace para restablecer la contraseña.
          </p>
        ) : null}
        <button type="submit" className="btn btn-ink btn-block form-submit" disabled={pending || success}>
          {pending ? 'Enviando enlace…' : 'Enviar enlace'} <span className="arrow">↗</span>
        </button>
        <div className="divider">o</div>
        <Link to="/login" className="btn btn-ghost btn-block form-alt">
          Volver al inicio de sesión
        </Link>
      </form>
    </AuthSplitLayout>
  )
}
