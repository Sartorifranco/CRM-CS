import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import { ApiError, apiFetch, setApiSessionRejectedHandler, setApiTokenGetter } from '../lib/api.ts'

interface Session {
  token: string | null
  tenantId: string | null
  userId: string | null
}

interface AuthContextValue extends Session {
  login: (email: string, password: string) => Promise<void>
  register: (
    companyName: string,
    name: string,
    email: string,
    password: string,
    acceptedTerms: boolean,
  ) => Promise<void>
  logout: () => void
  /** Reemplaza el token de la sesión (p. ej. el que devuelve el cambio de contraseña). */
  replaceToken: (token: string) => void
}

const AuthContext = createContext<AuthContextValue | null>(null)
const TOKEN_STORAGE_KEY = 'crm.token'

function readStoredToken(): string | null {
  try {
    const token = sessionStorage.getItem(TOKEN_STORAGE_KEY)
    return token && token.length > 0 ? token : null
  } catch {
    return null
  }
}

function storeToken(token: string | null): void {
  try {
    if (token) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, token)
    } else {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY)
    }
  } catch {
    // En modo privado sessionStorage puede fallar. La sesión sigue en memoria.
  }
}

function claimFromToken(token: string, key: 'tenantId' | 'userId'): string | null {
  const parts = token.split('.')
  const payload = parts[1]
  if (parts.length !== 3 || !payload) {
    return null
  }

  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!parsed || typeof parsed !== 'object' || !(key in parsed)) {
      return null
    }
    const value = (parsed as Record<string, unknown>)[key]
    return typeof value === 'string' && value.length > 0 ? value : null
  } catch {
    return null
  }
}

async function requestToken(
  path: string,
  body: Record<string, string | boolean>,
): Promise<string> {
  const data = await apiFetch<{ token?: unknown }>(path, {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (!data || typeof data.token !== 'string' || data.token.length === 0) {
    throw new ApiError('El backend no devolvió un token.', null)
  }
  return data.token
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const storedToken = readStoredToken()
  const [session, setSession] = useState<Session>({
    token: storedToken,
    tenantId: storedToken ? claimFromToken(storedToken, 'tenantId') : null,
    userId: storedToken ? claimFromToken(storedToken, 'userId') : null,
  })
  const tokenRef = useRef<string | null>(session.token)
  tokenRef.current = session.token
  setApiTokenGetter(() => tokenRef.current)
  setApiSessionRejectedHandler((rejectedToken) => {
    if (tokenRef.current === rejectedToken) {
      logout()
    }
  })

  function saveToken(token: string): void {
    tokenRef.current = token
    storeToken(token)
    setSession({
      token,
      tenantId: claimFromToken(token, 'tenantId'),
      userId: claimFromToken(token, 'userId'),
    })
  }

  async function login(email: string, password: string): Promise<void> {
    const token = await requestToken('/auth/login', {
      email: email.trim(),
      password,
    })
    saveToken(token)
  }

  async function register(
    companyName: string,
    name: string,
    email: string,
    password: string,
    acceptedTerms: boolean,
  ): Promise<void> {
    const token = await requestToken('/auth/register', {
      companyName: companyName.trim(),
      name: name.trim(),
      email: email.trim(),
      password,
      acceptedTerms,
    })
    saveToken(token)
  }

  function logout(): void {
    tokenRef.current = null
    storeToken(null)
    setSession({ token: null, tenantId: null, userId: null })
  }

  const value: AuthContextValue = {
    token: session.token,
    tenantId: session.tenantId,
    userId: session.userId,
    login,
    register,
    logout,
    replaceToken: saveToken,
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth tiene que usarse dentro de AuthProvider')
  }
  return context
}
