import { useState, type FormEvent } from 'react'
import { Link, Navigate, useNavigate } from 'react-router-dom'
import { AuthSplitLayout } from '../components/AuthSplitLayout.tsx'
import { ApiError } from '../lib/api.ts'
import { useAuth } from '../context/AuthContext.tsx'

export function LoginPage() {
  const { token, login } = useAuth()
  const navigate = useNavigate()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  if (token) {
    return <Navigate to="/" replace />
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setPending(true)
    try {
      await login(email, password)
      navigate('/', { replace: true })
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setError('Email o contraseña incorrectos.')
      } else {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo iniciar sesión.')
      }
      setPending(false)
    }
  }

  return (
    <AuthSplitLayout>
      <form onSubmit={onSubmit}>
        <div className="eyebrow">Bienvenido de nuevo</div>
        <h1 className="h1">Ingresá a Kora</h1>
        <p className="muted form-intro">
          ¿Todavía no tenés cuenta?{' '}
          <Link to="/register" className="link-underline">
            Probalo gratis 14 días
          </Link>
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
            disabled={pending}
          />
        </div>
        <div className="fgroup">
          <div className="fgroup-head">
            <label htmlFor="password">Contraseña</label>
            <Link to="/forgot-password" className="muted">
              ¿La olvidaste?
            </Link>
          </div>
          <input
            id="password"
            className={error ? 'input input-error' : 'input'}
            name="password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            required
            disabled={pending}
          />
        </div>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" className="btn btn-ink btn-block form-submit" disabled={pending}>
          {pending ? 'Ingresando…' : 'Ingresar'} <span className="arrow">↗</span>
        </button>
      </form>
    </AuthSplitLayout>
  )
}
