import { useState, type FormEvent, useEffect } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { AuthSplitLayout } from '../components/AuthSplitLayout.tsx'
import { ApiError, confirmPasswordReset } from '../lib/api.ts'

export function ResetPasswordPage() {
  const [searchParams] = useSearchParams()
  const [password, setPassword] = useState('')
  const [passwordRepeat, setPasswordRepeat] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [success, setSuccess] = useState(false)
  const [token, setToken] = useState<string | null>(null)

  useEffect(() => {
    const queryToken = searchParams.get('token')
    if (queryToken) {
      setToken(queryToken)
    } else {
      setError('El enlace de restablecimiento es inválido o falta.')
    }
  }, [searchParams])

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    if (!token) {
      setError('El enlace de restablecimiento es inválido o falta.')
      return
    }
    if (password.length < 8) {
      setError('La contraseña debe tener al menos 8 caracteres.')
      return
    }
    if (password !== passwordRepeat) {
      setError('Las contraseñas no coinciden.')
      return
    }
    setPending(true)
    try {
      await confirmPasswordReset(token, password)
      setSuccess(true)
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 400) {
        setError('El enlace no es válido o venció. Pedí uno nuevo.')
      } else {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo restablecer la contraseña.')
      }
      setPending(false)
    }
  }

  return (
    <AuthSplitLayout>
      <form onSubmit={onSubmit}>
        <div className="eyebrow">Recuperar acceso</div>
        <h1 className="h1">Restablecer contraseña</h1>
        <p className="muted form-intro">Elegí una contraseña nueva de al menos 8 caracteres.</p>
        <div className="fgroup">
          <label htmlFor="password">Nueva contraseña</label>
          <input
            id="password"
            className={error ? 'input input-error' : 'input'}
            name="password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            required
            disabled={pending || success || !token}
          />
        </div>
        <div className="fgroup">
          <label htmlFor="passwordRepeat">Repetir nueva contraseña</label>
          <input
            id="passwordRepeat"
            className={error ? 'input input-error' : 'input'}
            name="passwordRepeat"
            type="password"
            value={passwordRepeat}
            onChange={(event) => setPasswordRepeat(event.target.value)}
            autoComplete="new-password"
            required
            disabled={pending || success || !token}
          />
        </div>
        {error ? (
          <p className="form-error" role="alert">
            {error}{' '}
            {error === 'El enlace no es válido o venció. Pedí uno nuevo.' ? (
              <Link to="/forgot-password">Pedir nuevo enlace</Link>
            ) : null}
          </p>
        ) : null}
        {success ? (
          <p className="form-success">
            Tu contraseña ha sido restablecida. <Link to="/login">Iniciar sesión</Link>
          </p>
        ) : null}
        <button
          type="submit"
          className="btn btn-ink btn-block form-submit"
          disabled={pending || success || !token}
        >
          {pending ? 'Restableciendo…' : 'Restablecer contraseña'} <span className="arrow">↗</span>
        </button>
        <div className="divider">o</div>
        <Link to="/login" className="btn btn-ghost btn-block form-alt">
          Volver al inicio de sesión
        </Link>
      </form>
    </AuthSplitLayout>
  )
}
