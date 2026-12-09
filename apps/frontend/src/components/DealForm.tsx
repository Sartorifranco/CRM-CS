import { useState, type FormEvent } from 'react'
import { useToast } from '../context/ToastContext.tsx'
import { ApiError, createDeal, type Deal, type DealContact } from '../lib/api.ts'
import { contactDisplayName } from '../lib/contactLabel.ts'

function pesosToCents(raw: string): number | null {
  const normalized = raw.trim().replace(/\s/g, '').replace(',', '.')
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
    return null
  }
  const cents = Math.round(Number(normalized) * 100)
  if (!Number.isSafeInteger(cents) || cents > 2147483647) {
    return null
  }
  return cents
}

interface DealFormProps {
  contacts: DealContact[]
  lockedContact?: DealContact
  conversationId?: string
  onCreated: (deal: Deal) => void
  onCancel?: () => void
}

export function DealForm({
  contacts,
  lockedContact,
  conversationId,
  onCreated,
  onCancel,
}: DealFormProps) {
  const toast = useToast()
  const [contactId, setContactId] = useState(lockedContact?.id ?? contacts[0]?.id ?? '')
  const [title, setTitle] = useState('')
  const [value, setValue] = useState('0')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const selectedContactId = lockedContact?.id ?? contactId

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    const trimmedTitle = title.trim()
    if (!selectedContactId) {
      setError('Elegí un contacto.')
      return
    }
    if (!trimmedTitle) {
      setError('El título no puede estar vacío.')
      return
    }
    const cents = pesosToCents(value)
    if (cents === null) {
      setError('El valor tiene que ser un número con hasta dos decimales.')
      return
    }

    setSubmitting(true)
    try {
      const deal = await createDeal({
        contactId: selectedContactId,
        title: trimmedTitle,
        value: cents,
        ...(conversationId ? { conversationId } : {}),
      })
      setTitle('')
      setValue('0')
      toast.success(`Negocio creado: ${deal.title}`)
      onCreated(deal)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'No se pudo crear el negocio.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form className="pipeline-form" onSubmit={(event) => void handleSubmit(event)}>
      {lockedContact ? (
        <p className="muted">
          Contacto: {contactDisplayName(lockedContact, lockedContact.channelType)}
        </p>
      ) : (
        <label>
          Contacto
          <select
            className="select"
            value={contactId}
            onChange={(event) => setContactId(event.target.value)}
            disabled={submitting || contacts.length === 0}
            required
          >
            {contacts.length === 0 ? <option value="">Sin contactos</option> : null}
            {contacts.map((contact) => (
              <option key={contact.id} value={contact.id}>
                {contactDisplayName(contact, contact.channelType)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Título
        <input
          className="input"
          type="text"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={200}
          required
          disabled={submitting}
        />
      </label>
      <label>
        Valor
        <input
          className="input"
          type="text"
          inputMode="decimal"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="0,00"
          disabled={submitting}
        />
      </label>
      <p className="field-note">El valor se guarda en centavos. Usá coma o punto para los centavos.</p>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="pipeline-form-actions">
        <button
          className="btn btn-primary"
          type="submit"
          disabled={submitting || (!lockedContact && contacts.length === 0)}
        >
          {submitting ? 'Creando…' : 'Crear negocio'}
        </button>
        {onCancel ? (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onCancel}
            disabled={submitting}
          >
            Cancelar
          </button>
        ) : null}
      </div>
    </form>
  )
}
