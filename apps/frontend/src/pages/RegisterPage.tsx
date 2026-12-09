import { useState, type FormEvent } from 'react'
import { Link, Navigate, useNavigate } from 'react-router-dom'
import { AuthSplitLayout } from '../components/AuthSplitLayout.tsx'
import { ApiError } from '../lib/api.ts'
import { useAuth } from '../context/AuthContext.tsx'

export function RegisterPage() {
  const { token, register } = useAuth()
  const navigate = useNavigate()
  const [companyName, setCompanyName] = useState('')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [passwordRepeat, setPasswordRepeat] = useState('')
  const [acceptedTerms, setAcceptedTerms] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [emailTaken, setEmailTaken] = useState(false)
  const [pending, setPending] = useState(false)
  const [justRegistered, setJustRegistered] = useState(false)

  if (token) {
    return <Navigate to={justRegistered ? '/bienvenida' : '/'} replace />
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setEmailTaken(false)
    if (password !== passwordRepeat) {
      setError('Las contraseñas no coinciden.')
      return
    }
    if (!acceptedTerms) {
      setError('Tenés que aceptar los Términos y Condiciones y la Política de Privacidad.')
      return
    }
    setPending(true)
    try {
      await register(companyName, name, email, password, acceptedTerms)
      setJustRegistered(true)
      navigate('/bienvenida', { replace: true })
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setEmailTaken(true)
      } else if (caught instanceof ApiError && caught.status === 400) {
        setError('Los datos ingresados no son válidos.')
      } else {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo crear la cuenta.')
      }
      setPending(false)
    }
  }

  return (
    <AuthSplitLayout>
      <form onSubmit={onSubmit}>
        <div className="eyebrow">Prueba gratis de 14 días</div>
        <h1 className="h1">Creá tu cuenta</h1>
        <p className="muted form-intro">
          ¿Ya tenés cuenta?{' '}
          <Link to="/login" className="link-underline">
            Ingresá
          </Link>
        </p>
        <div className="fgroup">
          <label htmlFor="companyName">Empresa</label>
          <input
            id="companyName"
            className={error ? 'input input-error' : 'input'}
            name="companyName"
            value={companyName}
            onChange={(event) => setCompanyName(event.target.value)}
            placeholder="Nombre de tu empresa"
            autoComplete="organization"
            required
            disabled={pending}
          />
        </div>
        <div className="fgroup">
          <label htmlFor="name">Nombre</label>
          <input
            id="name"
            className={error ? 'input input-error' : 'input'}
            name="name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Tu nombre y apellido"
            autoComplete="name"
            required
            disabled={pending}
          />
        </div>
        <div className="fgroup">
          <label htmlFor="email">Email</label>
          <input
            id="email"
            className={error || emailTaken ? 'input input-error' : 'input'}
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
          <label htmlFor="password">Contraseña</label>
          <input
            id="password"
            className={error ? 'input input-error' : 'input'}
            name="password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            required
            disabled={pending}
          />
        </div>
        <div className="fgroup">
          <label htmlFor="passwordRepeat">Repetir contraseña</label>
          <input
            id="passwordRepeat"
            className={error ? 'input input-error' : 'input'}
            name="passwordRepeat"
            type="password"
            value={passwordRepeat}
            onChange={(event) => setPasswordRepeat(event.target.value)}
            autoComplete="new-password"
            required
            disabled={pending}
          />
        </div>
        <label className="terms-accept">
          <input
            type="checkbox"
            checked={acceptedTerms}
            onChange={(event) => setAcceptedTerms(event.target.checked)}
            disabled={pending}
          />
          <span>
            Acepto los{' '}
            <a href="/legal/terminos" target="_blank" rel="noopener noreferrer">
              Términos y Condiciones
            </a>{' '}
            y la{' '}
            <a href="/legal/privacidad" target="_blank" rel="noopener noreferrer">
              Política de Privacidad
            </a>
          </span>
        </label>
        {emailTaken ? (
          <p className="form-error" role="alert">
            Ya existe una cuenta con ese email. <Link to="/login">Iniciar sesión</Link>
          </p>
        ) : null}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          className="btn btn-ink btn-block form-submit"
          disabled={pending || !acceptedTerms}
        >
          {pending ? 'Creando cuenta…' : 'Crear cuenta'} <span className="arrow">↗</span>
        </button>
      </form>
    </AuthSplitLayout>
  )
}
