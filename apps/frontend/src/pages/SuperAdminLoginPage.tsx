import { useState, type FormEvent } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { AuthSplitLayout } from '../components/AuthSplitLayout.tsx'
import { useSuperAdminAuth } from '../context/SuperAdminAuthContext.tsx'
import { ApiError } from '../lib/api.ts'

export function SuperAdminLoginPage() {
  const { token, login } = useSuperAdminAuth()
  const navigate = useNavigate()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  if (token) {
    return <Navigate to="/superadmin" replace />
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setPending(true)
    try {
      await login(email, password)
      navigate('/superadmin', { replace: true })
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
        <div className="eyebrow">Administración del producto</div>
        <h1 className="h1">Super Admin</h1>
        <p className="muted form-intro">Ingresá con la cuenta de administración de Kora.</p>
        <div className="fgroup">
          <label htmlFor="superadmin-email">Email</label>
          <input
            id="superadmin-email"
            className={error ? 'input input-error' : 'input'}
            name="email"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            autoComplete="username"
            required
            disabled={pending}
          />
        </div>
        <div className="fgroup">
          <label htmlFor="superadmin-password">Contraseña</label>
          <input
            id="superadmin-password"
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
