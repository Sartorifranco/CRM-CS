import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import {
  ApiError,
  setSuperAdminApiSessionRejectedHandler,
  setSuperAdminApiTokenGetter,
  superAdminApiFetch,
} from '../lib/api.ts'

interface SuperAdminAuthContextValue {
  token: string | null
  login: (email: string, password: string) => Promise<void>
  logout: () => void
}

const SuperAdminAuthContext = createContext<SuperAdminAuthContextValue | null>(null)
const TOKEN_STORAGE_KEY = 'crm.superadmin.token'

function payloadFromToken(token: string): Record<string, unknown> | null {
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
    if (!parsed || typeof parsed !== 'object') {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function isSuperAdminToken(token: string): boolean {
  const payload = payloadFromToken(token)
  if (!payload) {
    return false
  }
  if ('tenantId' in payload || 'userId' in payload) {
    return false
  }
  return typeof payload.superAdminId === 'string' && payload.superAdminId.length > 0
}

function readStoredToken(): string | null {
  try {
    const token = sessionStorage.getItem(TOKEN_STORAGE_KEY)
    if (!token || !isSuperAdminToken(token)) {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY)
      return null
    }
    return token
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

export function SuperAdminAuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(readStoredToken)
  const tokenRef = useRef<string | null>(token)
  tokenRef.current = token
  setSuperAdminApiTokenGetter(() => tokenRef.current)
  setSuperAdminApiSessionRejectedHandler((rejectedToken) => {
    if (tokenRef.current === rejectedToken) {
      logout()
    }
  })

  function saveToken(next: string): void {
    if (!isSuperAdminToken(next)) {
      throw new ApiError('El backend no devolvió un token de super admin.', null)
    }
    tokenRef.current = next
    storeToken(next)
    setToken(next)
  }

  async function login(email: string, password: string): Promise<void> {
    const data = await superAdminApiFetch<{ token?: unknown }>('/superadmin/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: email.trim(), password }),
    })
    if (!data || typeof data.token !== 'string' || data.token.length === 0) {
      throw new ApiError('El backend no devolvió un token.', null)
    }
    saveToken(data.token)
  }

  function logout(): void {
    tokenRef.current = null
    storeToken(null)
    setToken(null)
  }

  const value: SuperAdminAuthContextValue = { token, login, logout }

  return <SuperAdminAuthContext.Provider value={value}>{children}</SuperAdminAuthContext.Provider>
}

export function useSuperAdminAuth(): SuperAdminAuthContextValue {
  const context = useContext(SuperAdminAuthContext)
  if (!context) {
    throw new Error('useSuperAdminAuth tiene que usarse dentro de SuperAdminAuthProvider')
  }
  return context
}
