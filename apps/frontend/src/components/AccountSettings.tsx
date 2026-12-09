import { useState, type FormEvent, useCallback } from 'react'
import { ApiError, apiFetch } from '../lib/api.ts'
import { useAuth } from '../context/AuthContext.tsx'

export function AccountSettings() {
  const { replaceToken } = useAuth()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newPasswordRepeat, setNewPasswordRepeat] = useState('')

  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setError(null)
      setSuccess(null)
      setIsSaving(true)

      if (newPassword !== newPasswordRepeat) {
        setError('Las nuevas contraseñas no coinciden.')
        setIsSaving(false)
        return
      }

      if (newPassword.length < 8) {
        setError('La nueva contraseña debe tener al menos 8 caracteres.')
        setIsSaving(false)
        return
      }

      try {
        // El cambio invalida todas las sesiones abiertas; esta sigue con el token nuevo.
        const data = await apiFetch<{ ok: boolean; token?: unknown }>('/auth/change-password', {
          method: 'POST',
          body: JSON.stringify({ currentPassword, newPassword }),
        })
        if (typeof data.token === 'string' && data.token.length > 0) {
          replaceToken(data.token)
        }
        setSuccess('Contraseña actualizada.')
        setCurrentPassword('')
        setNewPassword('')
        setNewPasswordRepeat('')
      } catch (caught) {
        if (caught instanceof ApiError) {
          if (caught.code === 'invalid_current_password') {
            setError('La contraseña actual no es correcta.')
          } else {
            setError(caught.message)
          }
        } else {
          setError('Error al actualizar la contraseña.')
        }
        console.error('Error changing password:', caught)
      } finally {
        setIsSaving(false)
      }
    },
    [currentPassword, newPassword, newPasswordRepeat, replaceToken],
  )

  return (
    <div className="card settings-section">
      <h3 className="h3">Mi cuenta</h3>
      <h4>Cambiar contraseña</h4>
      {error && <p className="form-error" role="alert">{error}</p>}
      {success && <p className="form-success" role="status">{success}</p>}

      <form onSubmit={handleSubmit} className="settings-form">
        <label htmlFor="currentPassword">Contraseña actual</label>
        <input
          id="currentPassword"
          type="password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          autoComplete="current-password"
          required
          disabled={isSaving}
        />

        <label htmlFor="newPassword">Nueva contraseña</label>
        <input
          id="newPassword"
          type="password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          autoComplete="new-password"
          required
          disabled={isSaving}
          minLength={8}
        />

        <label htmlFor="newPasswordRepeat">Repetir nueva contraseña</label>
        <input
          id="newPasswordRepeat"
          type="password"
          value={newPasswordRepeat}
          onChange={(e) => setNewPasswordRepeat(e.target.value)}
          autoComplete="new-password"
          required
          disabled={isSaving}
          minLength={8}
        />

        <button type="submit" className="btn btn-ink" disabled={isSaving}>
          {isSaving ? 'Guardando…' : 'Cambiar contraseña'}
        </button>
      </form>
    </div>
  )
}
