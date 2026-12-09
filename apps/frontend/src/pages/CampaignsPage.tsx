import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  ApiError,
  addCampaignRecipients,
  addCampaignRecipientsFromContacts,
  createCampaign,
  deleteCampaignRecipient,
  getCampaign,
  getCampaigns,
  getTags,
  isProductNotEnabledError,
  sendCampaign,
  type CampaignDetail,
  type CampaignRecipientInput,
  type CampaignRecipientStatus,
  type CampaignStatus,
  type CampaignSummary,
  type Tag,
} from '../lib/api.ts'
import { useToast } from '../context/ToastContext.tsx'
import { useConfirm } from '../components/ConfirmDialog.tsx'
import { ProductAccessBlocked } from '../components/ProductAccessBlocked.tsx'
import { TableSkeleton } from '../components/Skeleton.tsx'

const STATUS_LABEL: Record<CampaignStatus, string> = {
  draft: 'Borrador',
  sending: 'Enviando',
  completed: 'Completada',
}

const RECIPIENT_STATUS_LABEL = {
  pending: 'Pendiente',
  sent: 'Enviado',
  failed: 'Falló',
  unsubscribed: 'Baja',
} as const

function campaignStatusClass(status: CampaignStatus): string {
  if (status === 'completed') return 'tag tag-mint'
  if (status === 'sending') return 'tag tag-amber'
  return 'tag tag-neutral'
}

function recipientStatusClass(status: CampaignRecipientStatus): string {
  if (status === 'sent') return 'tag tag-mint'
  if (status === 'failed') return 'tag tag-red'
  if (status === 'unsubscribed') return 'tag tag-neutral'
  return 'tag tag-sage'
}

function parseRecipientLines(raw: string): CampaignRecipientInput[] {
  const recipients: CampaignRecipientInput[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) {
      continue
    }
    const comma = trimmed.indexOf(',')
    if (comma === -1) {
      recipients.push({ email: trimmed })
      continue
    }
    const email = trimmed.slice(0, comma).trim()
    const name = trimmed.slice(comma + 1).trim()
    recipients.push(name ? { email, name } : { email })
  }
  return recipients
}

export function CampaignsPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const [campaigns, setCampaigns] = useState<CampaignSummary[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<CampaignDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [productLocked, setProductLocked] = useState(false)

  const [formOpen, setFormOpen] = useState(false)
  const [name, setName] = useState('')
  const [subject, setSubject] = useState('')
  const [bodyTemplate, setBodyTemplate] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  const [recipientText, setRecipientText] = useState('')
  const [adding, setAdding] = useState(false)
  const [recipientNotice, setRecipientNotice] = useState<string | null>(null)
  const [recipientError, setRecipientError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)

  const [tags, setTags] = useState<Tag[]>([])
  const [selectedTagId, setSelectedTagId] = useState<string | null>(null)
  const [addingFromContacts, setAddingFromContacts] = useState(false)
  const [addFromContactsError, setAddFromContactsError] = useState<string | null>(null)
  const [addFromContactsNotice, setAddFromContactsNotice] = useState<string | null>(null)

  const loadCampaigns = useCallback(async () => {
    const list = await getCampaigns()
    setCampaigns(list)
    return list
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    const next = await getCampaign(id)
    setDetail(next)
    setCampaigns((current) =>
      current.map((campaign) =>
        campaign.id === next.id
          ? {
              id: next.id,
              name: next.name,
              subject: next.subject,
              status: next.status,
              createdAt: next.createdAt,
              counts: next.counts,
            }
          : campaign,
      ),
    )
    return next
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setProductLocked(false)
    loadCampaigns()
      .then(() => {
        if (!cancelled) {
          setError(null)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          if (isProductNotEnabledError(caught)) {
            setProductLocked(true)
            setError(null)
          } else {
            setError(caught instanceof ApiError ? caught.message : 'No se pudieron cargar las campañas.')
          }
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [loadCampaigns])

  useEffect(() => {
    let cancelled = false
    getTags()
      .then((list) => {
        if (!cancelled) {
          setTags(list)
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          // No hay un lugar específico para mostrar el error de tags, así que solo lo logueamos.
          console.error(
            'Error al cargar etiquetas:',
            caught instanceof ApiError ? caught.message : 'Error desconocido',
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      return
    }
    let cancelled = false
    loadDetail(selectedId).catch((caught: unknown) => {
      if (!cancelled) {
        setError(caught instanceof ApiError ? caught.message : 'No se pudo abrir la campaña.')
      }
    })
    return () => {
      cancelled = true
    }
  }, [selectedId, loadDetail])

  useEffect(() => {
    if (!selectedId || detail?.status !== 'sending') {
      return
    }
    const timer = window.setInterval(() => {
      loadDetail(selectedId).catch(() => {
        // El próximo ciclo vuelve a intentar. El envío sigue en el servidor.
      })
    }, 3000)
    return () => {
      window.clearInterval(timer)
    }
  }, [selectedId, detail?.status, loadDetail])

  const handleCreate = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setCreateError(null)
      if (!name.trim() || !subject.trim() || !bodyTemplate.trim()) {
        setCreateError('Nombre, asunto y cuerpo son obligatorios.')
        return
      }
      setCreating(true)
      try {
        const created = await createCampaign({
          name: name.trim(),
          subject: subject.trim(),
          bodyTemplate: bodyTemplate.trim(),
        })
        setName('')
        setSubject('')
        setBodyTemplate('')
      setFormOpen(false)
        setRecipientText('')
        setRecipientNotice(null)
        setSendError(null)
        await loadCampaigns()
        setSelectedId(created.id)
        toast.success(`Campaña creada: ${created.name}`)
      } catch (caught) {
        setCreateError(caught instanceof ApiError ? caught.message : 'No se pudo crear la campaña.')
      } finally {
        setCreating(false)
      }
    },
    [name, subject, bodyTemplate, loadCampaigns, toast],
  )

  const handleAddRecipients = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (!detail) {
        return
      }
      setRecipientError(null)
      setRecipientNotice(null)
      const recipients = parseRecipientLines(recipientText)
      if (recipients.length === 0) {
        setRecipientError('Pegá al menos un destinatario.')
        return
      }
      if (recipients.length > 500) {
        setRecipientError('Podés agregar hasta 500 destinatarios por vez.')
        return
      }
      setAdding(true)
      try {
        const result = await addCampaignRecipients(detail.id, recipients)
        setRecipientNotice(`Se agregaron ${result.added}. Se ignoraron ${result.ignored} (duplicados o suprimidos).`)
        setRecipientText('')
        await loadDetail(detail.id)
      } catch (caught) {
        setRecipientError(
          caught instanceof ApiError ? caught.message : 'No se pudieron agregar los destinatarios.',
        )
      } finally {
        setAdding(false)
      }
    },
    [detail, recipientText, loadDetail],
  )

  const handleRemove = useCallback(
    async (recipientId: string) => {
      if (!detail) {
        return
      }
      setRecipientError(null)
      try {
        await deleteCampaignRecipient(detail.id, recipientId)
        await loadDetail(detail.id)
        toast.success('Destinatario quitado.')
      } catch (caught) {
        toast.error(caught instanceof ApiError ? caught.message : 'No se pudo quitar el destinatario.')
      }
    },
    [detail, loadDetail, toast],
  )

  const handleAddRecipientsFromContacts = useCallback(async () => {
    if (!detail) {
      return
    }
    setAddFromContactsError(null)
    setAddFromContactsNotice(null)
    setAddingFromContacts(true)
    try {
      const result = await addCampaignRecipientsFromContacts(
        detail.id,
        selectedTagId ? { tagId: selectedTagId } : {},
      )
      setAddFromContactsNotice(
        `Se agregaron ${result.added} destinatarios (${result.skipped} salteados: sin email, repetidos o dados de baja).`,
      )
      await loadDetail(detail.id)
    } catch (caught) {
      setAddFromContactsError(
        caught instanceof ApiError
          ? caught.message
          : 'No se pudieron agregar los destinatarios desde los contactos.',
      )
    } finally {
      setAddingFromContacts(false)
    }
  }, [detail, selectedTagId, loadDetail])

  const handleSend = useCallback(async () => {
    if (!detail) {
      return
    }
    const pending = detail.recipients.filter((recipient) => recipient.status === 'pending').length
    if (pending === 0) {
      setSendError('Agregá al menos un destinatario pendiente.')
      return
    }
    const confirmed = await confirm({
      title: 'Enviar campaña',
      message: `Se va a mandar un email a ${pending} destinatarios. ¿Confirmás?`,
      confirmLabel: 'Enviar',
      tone: 'primary',
    })
    if (!confirmed) {
      return
    }
    setSending(true)
    setSendError(null)
    try {
      await sendCampaign(detail.id)
      await loadDetail(detail.id)
      toast.success('Campaña en envío.')
    } catch (caught) {
      const message = caught instanceof ApiError ? caught.message : 'No se pudo enviar la campaña.'
      setSendError(message)
      toast.error(message)
    } finally {
      setSending(false)
    }
  }, [detail, loadDetail, toast, confirm])

  const pendingCount = detail?.recipients.filter((recipient) => recipient.status === 'pending').length ?? 0

  if (productLocked) {
    return (
      <div className="campaigns-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Marketing</p>
            <h1 className="h1">Campañas</h1>
          </div>
        </div>
        <ProductAccessBlocked productName="Kora CRM" />
      </div>
    )
  }

  return (
    <div className="campaigns-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Marketing</p>
          <h1 className="h1">Campañas</h1>
          <p className="muted">
            Emails a tus contactos o a una lista propia. Cada mensaje lleva un enlace de baja.
          </p>
        </div>
        <button
          type="button"
          className={formOpen ? 'btn btn-ghost btn-sm' : 'btn btn-ink btn-sm'}
          aria-expanded={formOpen}
          onClick={() => setFormOpen((open) => !open)}
        >
          {formOpen ? 'Cerrar' : 'Nueva campaña'}
        </button>
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      {formOpen ? (
        <form className="card settings-form campaigns-form" onSubmit={handleCreate}>
          <h2 className="h2">Nueva campaña</h2>
          <label htmlFor="campaign-name">Nombre</label>
          <input
            id="campaign-name"
            className="input"
            type="text"
            value={name}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
          />
          <label htmlFor="campaign-subject">Asunto</label>
          <input
            id="campaign-subject"
            className="input"
            type="text"
            value={subject}
            maxLength={200}
            onChange={(event) => setSubject(event.target.value)}
          />
          <label htmlFor="campaign-body">Cuerpo</label>
          <textarea
            id="campaign-body"
            className="textarea"
            value={bodyTemplate}
            maxLength={20000}
            rows={8}
            onChange={(event) => setBodyTemplate(event.target.value)}
          />
          <p className="field-note">
            Usá {'{{nombre}}'} para poner el nombre de cada destinatario. Al final se agrega solo un enlace para darse de baja.
          </p>
          {createError ? (
            <p className="form-error" role="alert">
              {createError}
            </p>
          ) : null}
          <button className="btn btn-ink" type="submit" disabled={creating}>
            {creating ? 'Creando...' : 'Crear campaña'}
          </button>
        </form>
      ) : null}

      <div className="card">
        <h2 className="h2">Tus campañas</h2>
        {!loading && campaigns.length === 0 ? (
          <p className="muted">Todavía no hay campañas.</p>
        ) : null}
        {loading || campaigns.length > 0 ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Nombre</th>
                  <th>Asunto</th>
                  <th>Estado</th>
                  <th className="num">Pendientes</th>
                  <th className="num">Enviados</th>
                  <th className="num">Fallidos</th>
                  <th className="num">Dados de baja</th>
                </tr>
              </thead>
              <tbody>
                {loading ? <TableSkeleton columns={7} /> : null}
                {!loading
                  ? campaigns.map((campaign) => (
                  <tr
                    key={campaign.id}
                    className={campaign.id === selectedId ? 'is-selected' : undefined}
                  >
                    <td>
                      <button
                        type="button"
                        className="table-link"
                        onClick={() => {
                          setRecipientNotice(null)
                          setRecipientError(null)
                          setSendError(null)
                          setSelectedId(campaign.id)
                        }}
                      >
                        {campaign.name}
                      </button>
                    </td>
                    <td>{campaign.subject}</td>
                    <td>
                      <span className={campaignStatusClass(campaign.status)}>
                        {STATUS_LABEL[campaign.status]}
                      </span>
                    </td>
                    <td className="num">{campaign.counts.pending}</td>
                    <td className="num">{campaign.counts.sent}</td>
                    <td className="num">{campaign.counts.failed}</td>
                    <td className="num">{campaign.counts.unsubscribed}</td>
                  </tr>
                ))
                  : null}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      {detail ? (
        <article className="card campaign-detail">
          <header className="campaign-detail-header card-head">
            <h2 className="h2">{detail.name}</h2>
            <span className={campaignStatusClass(detail.status)}>{STATUS_LABEL[detail.status]}</span>
          </header>
          <p className="muted">{detail.subject}</p>
          <pre className="campaign-body">{detail.bodyTemplate}</pre>

          <h3 className="h3">Destinatarios</h3>
          {detail.recipients.length === 0 ? (
            <p className="muted">Esta campaña no tiene destinatarios.</p>
          ) : null}
          {detail.recipients.length > 0 ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Nombre</th>
                    <th>Estado</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {detail.recipients.map((recipient) => (
                    <tr key={recipient.id}>
                      <td>{recipient.email}</td>
                      <td>{recipient.name || '—'}</td>
                      <td>
                        <span className={recipientStatusClass(recipient.status)}>
                          {RECIPIENT_STATUS_LABEL[recipient.status]}
                        </span>
                        {recipient.error ? ` (${recipient.error})` : ''}
                      </td>
                      <td>
                        {detail.status === 'draft' && recipient.status === 'pending' ? (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() => {
                              void handleRemove(recipient.id)
                            }}
                          >
                            Quitar
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </article>
      ) : null}

      {detail?.status === 'draft' ? (
        <form className="card settings-form campaigns-form" onSubmit={handleAddRecipients}>
          <h2 className="h2">Agregar destinatarios</h2>

          <div className="field">
            <p className="muted">Desde tus contactos</p>
            <label htmlFor="campaign-contacts-tag">Etiqueta</label>
            <div className="control select">
              <select
                id="campaign-contacts-tag"
                value={selectedTagId ?? ''}
                onChange={(e) => setSelectedTagId(e.target.value || null)}
              >
                <option value="">Todos los contactos con email</option>
                {tags.map((tag) => (
                  <option key={tag.id} value={tag.id}>
                    {tag.name}
                  </option>
                ))}
              </select>
            </div>
            {addFromContactsNotice ? <p className="form-success">{addFromContactsNotice}</p> : null}
            {addFromContactsError ? (
              <p className="form-error" role="alert">
                {addFromContactsError}
              </p>
            ) : null}
            <button
              className="btn btn-ghost btn-sm"
              type="button"
              disabled={addingFromContacts}
              onClick={() => void handleAddRecipientsFromContacts()}
            >
              {addingFromContacts ? 'Agregando…' : 'Agregar contactos'}
            </button>
          </div>

          <p className="muted" style={{ margin: '1.5rem 0 1rem' }}>
            o pegá emails a mano
          </p>

          <label htmlFor="campaign-recipients">Uno por línea: email, o email, nombre</label>
          <textarea
            id="campaign-recipients"
            className="textarea"
            value={recipientText}
            rows={6}
            placeholder={'ana@empresa.com, Ana\nbeto@empresa.com'}
            onChange={(event) => setRecipientText(event.target.value)}
          />
          {recipientNotice ? <p className="form-success">{recipientNotice}</p> : null}
          {recipientError ? (
            <p className="form-error" role="alert">
              {recipientError}
            </p>
          ) : null}
          <button className="btn btn-ghost" type="submit" disabled={adding}>
            {adding ? 'Agregando...' : 'Agregar destinatarios'}
          </button>
        </form>
      ) : null}

      {detail?.status === 'draft' ? (
        <div className="card campaign-send">
          <h2 className="h2">Enviar campaña</h2>
          <p className="muted">
            Manda el email a los destinatarios pendientes. Después de confirmar, el envío no se puede
            deshacer.
          </p>
          {sendError ? (
            <p className="form-error" role="alert">
              {sendError}
            </p>
          ) : null}
          <button
            className="btn btn-ink"
            type="button"
            disabled={sending || pendingCount === 0}
            onClick={() => void handleSend()}
          >
            {sending ? 'Enviando...' : `Enviar a ${pendingCount} destinatarios`}
          </button>
        </div>
      ) : null}
    </div>
  )
}
