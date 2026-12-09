import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ContactCard } from '../components/ContactCard.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { useAuth } from '../context/AuthContext.tsx'
import { useToast } from '../context/ToastContext.tsx'
import { ApiError, apiFetch, deleteContact } from '../lib/api.ts'

interface TeamMember {
  id: string
  name: string
  email: string
  role: 'admin' | 'agent'
}

export function ContactDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const toast = useToast()
  const confirm = useConfirm()
  const { userId } = useAuth()
  const [isAdmin, setIsAdmin] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (!userId) {
      setIsAdmin(false)
      return
    }
    let cancelled = false
    apiFetch<TeamMember[]>('/team')
      .then((members) => {
        if (!cancelled) {
          const me = members.find((member) => member.id === userId)
          setIsAdmin(me?.role === 'admin')
        }
      })
      .catch(() => {
        if (!cancelled) setIsAdmin(false)
      })
    return () => {
      cancelled = true
    }
  }, [userId])

  async function handleDelete() {
    if (!id) return
    const ok = await confirm({
      title: 'Eliminar contacto',
      message: '¿Eliminar este contacto? Esta acción no se puede deshacer.',
      confirmLabel: 'Eliminar',
      cancelLabel: 'Cancelar',
      tone: 'danger',
    })
    if (!ok) return

    setDeleting(true)
    try {
      await deleteContact(id)
      toast.success('Contacto eliminado.')
      navigate('/contactos')
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409 && caught.code === 'contact_has_history') {
        toast.error('No se puede eliminar: tiene conversaciones, ventas, turnos o pedidos')
      } else if (caught instanceof ApiError && caught.status === 404) {
        toast.error('Contacto no encontrado')
        navigate('/contactos')
      } else {
        toast.error(caught instanceof ApiError ? caught.message : 'No se pudo eliminar el contacto.')
      }
    } finally {
      setDeleting(false)
    }
  }

  if (!id) {
    return (
      <div className="page-enter">
        <p className="muted">Contacto no encontrado</p>
      </div>
    )
  }

  return (
    <div className="contact-detail-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">
            <Link className="table-link" to="/contactos">
              Contactos
            </Link>
          </p>
          <h1 className="h1">Ficha del contacto</h1>
        </div>
        {isAdmin ? (
          <div className="inbox-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void handleDelete()}
              disabled={deleting}
            >
              {deleting ? 'Eliminando…' : 'Eliminar contacto'}
            </button>
          </div>
        ) : null}
      </div>

      <ContactCard contactId={id} variant="page" />
    </div>
  )
}
