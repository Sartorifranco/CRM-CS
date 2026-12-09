import { useState, type FormEvent, useCallback, useEffect } from 'react'
import { ApiError, apiFetch } from '../lib/api.ts'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'

interface Agent {
  id: string
  name: string
  email: string
  role: 'admin' | 'agent'
}

export function TeamSettings() {
  const toast = useToast()
  const confirm = useConfirm()
  const [agents, setAgents] = useState<Agent[]>([])
  const [isLoadingAgents, setIsLoadingAgents] = useState(true)
  const [loadingError, setLoadingError] = useState<string | null>(null)

  const [inviteName, setInviteName] = useState('')
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<'agent' | 'admin'>('agent')
  const [isInviting, setIsInviting] = useState(false)
  const [inviteError, setInviteError] = useState<string | null>(null)
  const [inviteSuccess, setInviteSuccess] = useState<string | null>(null)

  // Nuevos estados para la eliminación de agentes
  const [removingAgentId, setRemovingAgentId] = useState<string | null>(null)
  const [removeAgentError, setRemoveAgentError] = useState<string | null>(null)

  const fetchAgents = useCallback(async () => {
    setIsLoadingAgents(true)
    setLoadingError(null)
    try {
      const data = await apiFetch<Agent[]>('/team')
      setAgents(data)
    } catch (caught) {
      setLoadingError(
        caught instanceof ApiError
          ? caught.message
          : 'No se pudo cargar el equipo.',
      )
      console.error('Error fetching agents:', caught)
    } finally {
      setIsLoadingAgents(false)
    }
  }, [])

  useEffect(() => {
    fetchAgents()
  }, [fetchAgents])

  const handleInviteSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setInviteError(null)
      setInviteSuccess(null)
      setIsInviting(true)

      if (!inviteName || !inviteEmail) {
        setInviteError('Nombre y Email son obligatorios.')
        setIsInviting(false)
        return
      }

      try {
        const body = {
          name: inviteName,
          email: inviteEmail,
          role: inviteRole,
        }
        const newAgent = await apiFetch<Agent>('/team/invite', {
          method: 'POST',
          body: JSON.stringify(body),
        })
        setAgents((prevAgents) => [...prevAgents, newAgent])
        setInviteName('')
        setInviteEmail('')
        setInviteRole('agent')
        setInviteSuccess('Invitación enviada. Le mandamos las credenciales por mail.')
        toast.success(`Invitación enviada a ${newAgent.name}.`)
      } catch (caught) {
        if (caught instanceof ApiError) {
          if (caught.status === 409 && caught.message === 'email_already_registered') {
            setInviteError('Ya existe una cuenta con ese email.')
          } else if (
            caught.status === 409 &&
            (caught.code === 'plan_limit' || caught.message === 'plan_limit_reached')
          ) {
            setInviteError(
              caught.code === 'plan_limit' && caught.message && caught.message !== 'plan_limit'
                ? caught.message
                : 'Llegaste al máximo de personas de tu plan. Podés cambiar de plan en Facturación.',
            )
          } else if (caught.status === 409) {
            setInviteError(caught.message)
          } else if (caught.status === 403) {
            setInviteError('Solo un administrador puede invitar personas.')
          } else {
            setInviteError(caught.message)
          }
        } else {
          setInviteError('Error al enviar la invitación.')
        }
        console.error('Error inviting agent:', caught)
      } finally {
        setIsInviting(false)
      }
    },
    [inviteName, inviteEmail, inviteRole, toast],
  )

  const handleRemoveAgent = useCallback(
    async (agentId: string, agentName: string) => {
      const accepted = await confirm({
        title: 'Quitar del equipo',
        message: `¿Quitar a ${agentName} del equipo?`,
        confirmLabel: 'Quitar',
        tone: 'danger',
      })
      if (!accepted) {
        return
      }

      setRemovingAgentId(agentId)
      setRemoveAgentError(null)
      try {
        await apiFetch<{ ok: boolean }>(`/team/${agentId}`, {
          method: 'DELETE',
        })
        setAgents((prevAgents) => prevAgents.filter((agent) => agent.id !== agentId))
        toast.success(`${agentName} ya no está en el equipo.`)
      } catch (caught) {
        const message = (() => {
          if (caught instanceof ApiError) {
            if (caught.status === 400) {
              if (caught.message === 'cannot_remove_last_admin') {
                return 'No podés quitar al único administrador del equipo.'
              }
              if (caught.message === 'cannot_remove_self') {
                return 'No podés quitarte a vos mismo.'
              }
              return caught.message
            }
            if (caught.status === 404) {
              return 'Esa persona ya no está en el equipo.'
            }
            return caught.message
          }
          return 'No se pudo quitar a esa persona.'
        })()
        setRemoveAgentError(message)
        toast.error(message)
        console.error('Error removing agent:', caught)
      } finally {
        setRemovingAgentId(null)
      }
    },
    [toast, confirm],
  )

  return (
    <div className="card settings-section">
      <h3 className="h3">Equipo</h3>
      <p className="muted">Invitá a tu equipo y elegí quién puede administrar la cuenta.</p>

      <h4>Personas del equipo</h4>
      {isLoadingAgents ? (
        <p className="muted">Cargando agentes…</p>
      ) : (
        <>
          {loadingError && <p className="form-error" role="alert">{loadingError}</p>}
          {removeAgentError && <p className="form-error" role="alert">{removeAgentError}</p>}
          {agents.length === 0 ? (
            <p className="muted">Todavía no invitaste a nadie.</p>
          ) : (
            <ul className="agent-list">
              {agents.map((agent) => (
                <li key={agent.id}>
                  {agent.name} ({agent.email}) — {agent.role === 'admin' ? 'Administrador' : 'Integrante'}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => handleRemoveAgent(agent.id, agent.name)}
                    disabled={isInviting || removingAgentId === agent.id}
                  >
                    {removingAgentId === agent.id ? 'Quitando…' : 'Quitar'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <h4>Invitar a alguien</h4>
      {inviteError && <p className="form-error" role="alert">{inviteError}</p>}
      {inviteSuccess && <p className="form-success" role="status">{inviteSuccess}</p>}

      <form onSubmit={handleInviteSubmit} className="settings-form">
        <label htmlFor="inviteName">Nombre</label>
        <input
          id="inviteName"
          type="text"
          value={inviteName}
          onChange={(e) => setInviteName(e.target.value)}
          required
          disabled={isInviting}
        />

        <label htmlFor="inviteEmail">Email</label>
        <input
          id="inviteEmail"
          type="email"
          value={inviteEmail}
          onChange={(e) => setInviteEmail(e.target.value)}
          required
          disabled={isInviting}
        />

        <label htmlFor="inviteRole">Rol</label>
        <select
          id="inviteRole"
          value={inviteRole}
          onChange={(e) => setInviteRole(e.target.value as 'agent' | 'admin')}
          disabled={isInviting}
        >
          <option value="agent">Integrante</option>
          <option value="admin">Administrador</option>
        </select>

        <button type="submit" className="btn btn-ink" disabled={isInviting}>
          {isInviting ? 'Enviando invitación…' : 'Enviar invitación'}
        </button>
      </form>
    </div>
  )
}
