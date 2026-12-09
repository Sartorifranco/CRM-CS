import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useConfirm } from '../../components/ConfirmDialog.tsx'
import { Modal } from '../../components/Modal.tsx'
import { ListSkeleton } from '../../components/Skeleton.tsx'
import { useToast } from '../../context/ToastContext.tsx'
import {
  ApiError,
  cancelStoreOrder,
  formatStorePrice,
  getStore,
  getStoreOrder,
  isProductNotEnabledError,
  resendStoreOrderNotification,
  updateStoreOrderStatus,
  updateStoreOrderTracking,
  type Store,
  type StoreOrder,
  type StoreOrderAdvanceStatus,
  type StoreOrderEvent,
  type StoreOrderNotifyEvent,
} from '../../lib/api.ts'
import {
  asStoreNumber,
  formatDateTime,
  isOrderNotifyEvent,
  orderAdvanceActionLabel,
  orderFlowStatuses,
  orderStatusClass,
  orderStatusLabel,
  ProductLockedEmpty,
  shippingMethodLabel,
  storeErrorMessage,
} from './storeShared.tsx'

function canCancel(status: StoreOrder['status']): boolean {
  return status === 'pending_payment' || status === 'paid' || status === 'preparing'
}

function needsRefundNotice(status: StoreOrder['status']): boolean {
  return status === 'paid' || status === 'preparing'
}

function advanceFlow(method: StoreOrder['shippingMethod']): StoreOrderAdvanceStatus[] {
  return method === 'pickup'
    ? ['preparing', 'ready_for_pickup', 'delivered']
    : ['preparing', 'shipped', 'delivered']
}

function reachableStatuses(order: StoreOrder): StoreOrderAdvanceStatus[] {
  if (order.status === 'pending_payment' || order.status === 'cancelled' || order.status === 'delivered') {
    return []
  }
  const flow = advanceFlow(order.shippingMethod)
  if (order.status === 'paid') {
    return [...flow]
  }
  const currentIdx = flow.indexOf(order.status as StoreOrderAdvanceStatus)
  if (currentIdx < 0) {
    return []
  }
  return flow.slice(currentIdx + 1)
}

function stepDateFor(
  order: StoreOrder,
  step: 'paid' | 'preparing' | 'shipped' | 'ready_for_pickup' | 'delivered',
): string | null {
  switch (step) {
    case 'paid':
      return order.paidAt
    case 'preparing':
      return order.preparingAt
    case 'shipped':
      return order.shippedAt
    case 'ready_for_pickup':
      return order.readyAt
    case 'delivered':
      return order.deliveredAt
  }
}

function isStepDone(
  order: StoreOrder,
  step: 'paid' | 'preparing' | 'shipped' | 'ready_for_pickup' | 'delivered',
): boolean {
  const flow = orderFlowStatuses(order.shippingMethod)
  const stepIdx = flow.indexOf(step)
  const currentIdx = flow.indexOf(
    order.status as 'paid' | 'preparing' | 'shipped' | 'ready_for_pickup' | 'delivered',
  )
  if (currentIdx >= 0) {
    return stepIdx <= currentIdx
  }
  return Boolean(stepDateFor(order, step))
}

function channelLabel(channel: StoreOrderEvent['channel']): string {
  if (channel === 'email') return 'Email'
  if (channel === 'whatsapp') return 'WhatsApp'
  return 'canal'
}

function notifyConfirmMessage(status: StoreOrderAdvanceStatus, store: Store | null): string {
  const label = orderStatusLabel(status)
  const base = `¿Pasar el pedido a «${label}»?`
  if (status === 'preparing') {
    return base
  }
  const notifyOn = Boolean(store?.notifyEmail || store?.notifyWhatsApp)
  return notifyOn
    ? `${base} Se avisará al comprador.`
    : `${base} Los avisos al comprador están deshabilitados en la tienda.`
}

function isHttpsUrl(value: string): boolean {
  return /^https:\/\//i.test(value)
}

export function StoreOrderDetailPage() {
  const { id = '' } = useParams()
  const toast = useToast()
  const confirm = useConfirm()

  const [order, setOrder] = useState<StoreOrder | null>(null)
  const [store, setStore] = useState<Store | null>(null)
  const [loading, setLoading] = useState(true)
  const [productLocked, setProductLocked] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [cancelOpen, setCancelOpen] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelling, setCancelling] = useState(false)

  const [statusBusy, setStatusBusy] = useState(false)
  const [skipMenuOpen, setSkipMenuOpen] = useState(false)
  const skipMenuRef = useRef<HTMLDivElement>(null)

  const [shipModalOpen, setShipModalOpen] = useState(false)
  const [shipModalMode, setShipModalMode] = useState<'ship' | 'edit'>('ship')
  const [trackingCode, setTrackingCode] = useState('')
  const [trackingUrl, setTrackingUrl] = useState('')
  const [shipNote, setShipNote] = useState('')
  const [shipError, setShipError] = useState<string | null>(null)
  const [shipSaving, setShipSaving] = useState(false)

  const [notifyBusy, setNotifyBusy] = useState<string | null>(null)

  async function refreshOrder(orderId: string) {
    const data = await getStoreOrder(orderId)
    setOrder(data)
    return data
  }

  useEffect(() => {
    let cancelled = false
    if (!id) {
      setError('Pedido no encontrado.')
      setLoading(false)
      return
    }
    setLoading(true)
    Promise.all([getStoreOrder(id), getStore().catch(() => null)])
      .then(([data, storeData]) => {
        if (cancelled) return
        setOrder(data)
        setStore(storeData)
        setProductLocked(false)
        setError(null)
      })
      .catch((caught: unknown) => {
        if (cancelled) return
        if (isProductNotEnabledError(caught)) {
          setProductLocked(true)
          setError(null)
        } else if (caught instanceof ApiError && caught.status === 404) {
          setError('Pedido no encontrado.')
        } else {
          setError(storeErrorMessage(caught, 'No se pudo cargar el pedido.'))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [id])

  useEffect(() => {
    if (!skipMenuOpen) return
    function onPointerDown(event: MouseEvent) {
      if (!skipMenuRef.current?.contains(event.target as Node)) {
        setSkipMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [skipMenuOpen])

  async function openCancel() {
    if (!order || !canCancel(order.status)) return
    const refund = needsRefundNotice(order.status)
    const accepted = await confirm({
      title: 'Cancelar pedido',
      message: refund
        ? 'El dinero no se devuelve automáticamente: hacé el reintegro desde Mercado Pago. ¿Cancelar este pedido?'
        : '¿Cancelar este pedido? Se devolverá el stock a inventario.',
      confirmLabel: 'Continuar',
      tone: 'danger',
    })
    if (!accepted) return
    setCancelReason('')
    setCancelOpen(true)
  }

  async function onCancelSubmit(event: FormEvent) {
    event.preventDefault()
    if (!order) return
    setCancelling(true)
    try {
      const reason = cancelReason.trim()
      const updated = await cancelStoreOrder(order.id, reason ? { reason } : undefined)
      setOrder(updated)
      setCancelOpen(false)
      toast.success(`Pedido #${updated.number} cancelado.`)
    } catch (caught) {
      toast.error(storeErrorMessage(caught, 'No se pudo cancelar el pedido.'))
    } finally {
      setCancelling(false)
    }
  }

  function openShipModal(mode: 'ship' | 'edit') {
    if (!order) return
    setShipModalMode(mode)
    setTrackingCode(order.trackingCode ?? '')
    setTrackingUrl(order.trackingUrl ?? '')
    setShipNote('')
    setShipError(null)
    setShipModalOpen(true)
    setSkipMenuOpen(false)
  }

  async function applyStatus(
    status: StoreOrderAdvanceStatus,
    extras?: { trackingCode?: string; trackingUrl?: string; note?: string },
  ) {
    if (!order) return
    setStatusBusy(true)
    try {
      const updated = await updateStoreOrderStatus(order.id, {
        status,
        ...extras,
      })
      setOrder(updated)
      toast.success(`Pedido #${updated.number}: ${orderStatusLabel(updated.status)}.`)
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409 && caught.message) {
        toast.error(caught.message)
      } else {
        toast.error(storeErrorMessage(caught, 'No se pudo actualizar el estado.'))
      }
      throw caught
    } finally {
      setStatusBusy(false)
    }
  }

  async function requestAdvance(status: StoreOrderAdvanceStatus) {
    if (!order || statusBusy) return
    setSkipMenuOpen(false)
    if (status === 'shipped') {
      openShipModal('ship')
      return
    }
    const accepted = await confirm({
      title: orderAdvanceActionLabel(status),
      message: notifyConfirmMessage(status, store),
      confirmLabel: orderAdvanceActionLabel(status),
    })
    if (!accepted) return
    try {
      await applyStatus(status)
    } catch {
      // toast already shown
    }
  }

  async function onShipSubmit(event: FormEvent) {
    event.preventDefault()
    if (!order) return
    const code = trackingCode.trim()
    const url = trackingUrl.trim()
    if (url && !isHttpsUrl(url)) {
      setShipError('El link de seguimiento tiene que empezar con https://')
      return
    }
    setShipError(null)
    setShipSaving(true)
    try {
      if (shipModalMode === 'edit') {
        const updated = await updateStoreOrderTracking(order.id, {
          trackingCode: code || null,
          trackingUrl: url || null,
        })
        setOrder(updated)
        toast.success('Seguimiento actualizado.')
      } else {
        const note = shipNote.trim()
        await applyStatus('shipped', {
          trackingCode: code || undefined,
          trackingUrl: url || undefined,
          note: note || undefined,
        })
      }
      setShipModalOpen(false)
    } catch (caught) {
      if (shipModalMode === 'edit') {
        if (caught instanceof ApiError && caught.status === 409 && caught.message) {
          toast.error(caught.message)
        } else {
          toast.error(storeErrorMessage(caught, 'No se pudo guardar el seguimiento.'))
        }
      }
    } finally {
      setShipSaving(false)
    }
  }

  async function resendNotify(event: StoreOrderNotifyEvent, busyKey: string) {
    if (!order || notifyBusy) return
    setNotifyBusy(busyKey)
    try {
      const result = await resendStoreOrderNotification(order.id, { event })
      const channels = result.queued.map((c) => channelLabel(c)).join(' y ')
      toast.success(
        result.queued.length > 0
          ? `Aviso encolado por ${channels}.`
          : 'No había canales para encolar el aviso.',
      )
      await refreshOrder(order.id)
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409 && caught.message) {
        toast.error(caught.message)
      } else {
        toast.error(storeErrorMessage(caught, 'No se pudo reenviar el aviso.'))
      }
    } finally {
      setNotifyBusy(null)
    }
  }

  if (productLocked) {
    return <ProductLockedEmpty eyebrow="Tienda" title="Pedido" />
  }

  if (loading) {
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">Pedido</h1>
          </div>
        </div>
        <ListSkeleton rows={6} />
      </div>
    )
  }

  if (error || !order) {
    return (
      <div className="store-page page-enter">
        <div className="inbox-head">
          <div>
            <p className="eyebrow">Tienda</p>
            <h1 className="h1">Pedido</h1>
          </div>
        </div>
        <p className="form-error" role="alert">
          {error ?? 'Pedido no encontrado.'}
        </p>
        <Link className="btn btn-ghost" to="/tienda/pedidos">
          Volver a pedidos
        </Link>
      </div>
    )
  }

  const currency = order.currency || 'ARS'
  const address = order.shippingAddress
  const reachable = reachableStatuses(order)
  const primaryStatus = reachable[0] ?? null
  const skipStatuses = reachable.slice(1)
  const showStepper =
    order.status !== 'pending_payment' && order.status !== 'cancelled'
  const showTracking =
    order.shippingMethod === 'shipping' &&
    (order.status === 'shipped' || order.status === 'delivered')
  const events = order.events ?? []
  const lastNotifyEvent = isOrderNotifyEvent(order.status) ? order.status : null

  return (
    <div className="store-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Tienda</p>
          <h1 className="h1">
            Pedido #{order.number}{' '}
            <span className={orderStatusClass(order.status)}>{orderStatusLabel(order.status)}</span>
          </h1>
          <p className="muted">Creado {formatDateTime(order.createdAt)}</p>
        </div>
        <div className="inbox-actions">
          <Link className="btn btn-ghost" to="/tienda/pedidos">
            Volver
          </Link>
          {primaryStatus ? (
            <div className="store-order-actions">
              <button
                type="button"
                className="btn btn-ink"
                disabled={statusBusy || shipSaving}
                onClick={() => void requestAdvance(primaryStatus)}
              >
                {statusBusy ? 'Actualizando…' : orderAdvanceActionLabel(primaryStatus)}
              </button>
              {skipStatuses.length > 0 ? (
                <div className="deal-menu" ref={skipMenuRef}>
                  <button
                    type="button"
                    className="deal-menu-btn"
                    aria-label="Saltar a otro estado"
                    aria-expanded={skipMenuOpen}
                    disabled={statusBusy || shipSaving}
                    onClick={() => setSkipMenuOpen((open) => !open)}
                  >
                    ⋯
                  </button>
                  {skipMenuOpen ? (
                    <div className="deal-menu-pop" role="menu">
                      {skipStatuses.map((status) => (
                        <button
                          key={status}
                          type="button"
                          role="menuitem"
                          onClick={() => void requestAdvance(status)}
                        >
                          {orderAdvanceActionLabel(status)}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {canCancel(order.status) ? (
            <button type="button" className="btn btn-danger" onClick={() => void openCancel()}>
              Cancelar pedido
            </button>
          ) : null}
        </div>
      </div>

      {order.status === 'cancelled' ? (
        <section className="card store-form store-order-cancelled">
          <p className="eyebrow">Estado</p>
          <h2 className="h3 card-title">
            <span className={orderStatusClass('cancelled')}>Cancelado</span>
          </h2>
          {order.cancelledAt ? (
            <p className="muted">Cancelado {formatDateTime(order.cancelledAt)}</p>
          ) : null}
          {order.cancelReason ? <p className="muted">Motivo: {order.cancelReason}</p> : null}
        </section>
      ) : null}

      {showStepper ? (
        <section className="card store-form">
          <p className="eyebrow">Progreso</p>
          <h2 className="h3 card-title">Seguimiento del pedido</h2>
          <ol className="store-order-stepper">
            {orderFlowStatuses(order.shippingMethod).map((step) => {
              const done = isStepDone(order, step)
              const current = order.status === step
              const date = stepDateFor(order, step)
              return (
                <li
                  key={step}
                  className={`store-order-step${done ? ' is-done' : ''}${current ? ' is-current' : ''}`}
                >
                  <span className="store-order-step-dot" aria-hidden="true" />
                  <div className="store-order-step-body">
                    <span className="store-order-step-label">{orderStatusLabel(step)}</span>
                    {done && date ? (
                      <span className="muted store-order-step-date">{formatDateTime(date)}</span>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ol>
        </section>
      ) : null}

      <div className="store-order-grid">
        <section className="card">
          <div className="card-head">
            <div>
              <p className="eyebrow">Pedido</p>
              <h2 className="h3 card-title">Ítems</h2>
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Producto</th>
                  <th>SKU</th>
                  <th>Cant.</th>
                  <th>Unitario</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {order.items.map((item, index) => (
                  <tr key={`${item.sku}-${index}`}>
                    <td>
                      <div>{item.productName}</div>
                      {item.variantLabel ? <div className="muted">{item.variantLabel}</div> : null}
                    </td>
                    <td>{item.sku}</td>
                    <td className="num">{item.quantity}</td>
                    <td className="num">{formatStorePrice(asStoreNumber(item.unitPrice), currency)}</td>
                    <td className="num">{formatStorePrice(asStoreNumber(item.lineTotal), currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="store-order-totals">
            <div>
              <dt>Subtotal</dt>
              <dd>{formatStorePrice(asStoreNumber(order.subtotal), currency)}</dd>
            </div>
            <div>
              <dt>Envío</dt>
              <dd>{formatStorePrice(asStoreNumber(order.shippingCost), currency)}</dd>
            </div>
            <div className="is-total">
              <dt>Total</dt>
              <dd>{formatStorePrice(asStoreNumber(order.total), currency)}</dd>
            </div>
          </dl>
        </section>

        <div className="store-order-side">
          <section className="card store-form">
            <p className="eyebrow">Comprador</p>
            <h2 className="h3 card-title">{order.buyerName}</h2>
            <p className="muted">{order.buyerEmail}</p>
            {order.buyerPhone ? <p className="muted">{order.buyerPhone}</p> : null}
          </section>

          <section className="card store-form">
            <p className="eyebrow">Entrega</p>
            <h2 className="h3 card-title">{shippingMethodLabel(order.shippingMethod)}</h2>
            {order.shippingMethod === 'pickup' ? (
              <p className="muted">Retiro en el local</p>
            ) : address ? (
              <div className="store-address">
                <p>{address.street}</p>
                <p>
                  {address.postalCode} {address.city}
                </p>
                <p>{address.province}</p>
                {address.notes ? <p className="muted">{address.notes}</p> : null}
              </div>
            ) : (
              <p className="muted">Sin dirección</p>
            )}
          </section>

          {showTracking ? (
            <section className="card store-form">
              <div className="card-head">
                <div>
                  <p className="eyebrow">Seguimiento</p>
                  <h2 className="h3 card-title">Envío</h2>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => openShipModal('edit')}
                >
                  Editar
                </button>
              </div>
              {order.trackingCode ? (
                <p>
                  Código: <code>{order.trackingCode}</code>
                </p>
              ) : (
                <p className="muted">Sin código de seguimiento</p>
              )}
              {order.trackingUrl ? (
                <p>
                  <a
                    className="link-underline"
                    href={order.trackingUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Ver seguimiento
                  </a>
                </p>
              ) : (
                <p className="muted">Sin link de seguimiento</p>
              )}
            </section>
          ) : null}

          <section className="card store-form">
            <p className="eyebrow">Pago</p>
            <h2 className="h3 card-title">
              <span className={orderStatusClass(order.status)}>{orderStatusLabel(order.status)}</span>
            </h2>
            {order.paidAt ? <p className="muted">Pagado {formatDateTime(order.paidAt)}</p> : null}
            {order.cancelledAt ? (
              <p className="muted">Cancelado {formatDateTime(order.cancelledAt)}</p>
            ) : null}
            {order.cancelReason ? <p className="muted">Motivo: {order.cancelReason}</p> : null}
            {order.mpPaymentId ? (
              <p className="muted">
                Mercado Pago: <code>{order.mpPaymentId}</code>
              </p>
            ) : (
              <p className="muted">Sin id de Mercado Pago</p>
            )}
          </section>
        </div>
      </div>

      <section className="card store-form">
        <div className="card-head">
          <div>
            <p className="eyebrow">Historial</p>
            <h2 className="h3 card-title">Actividad del pedido</h2>
          </div>
          {lastNotifyEvent ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={Boolean(notifyBusy)}
              onClick={() => void resendNotify(lastNotifyEvent, 'last')}
            >
              {notifyBusy === 'last' ? 'Reenviando…' : 'Reenviar último aviso'}
            </button>
          ) : null}
        </div>

        {events.length === 0 ? (
          <p className="muted">Todavía no hay eventos registrados.</p>
        ) : (
          <ol className="store-order-timeline">
            {events.map((event) => {
              const actor = event.actorName?.trim() || 'Sistema'
              return (
                <li key={event.id} className="store-order-timeline-item">
                  <div className="store-order-timeline-meta">
                    <time dateTime={event.createdAt}>{formatDateTime(event.createdAt)}</time>
                    <span className="muted">{actor}</span>
                  </div>
                  {event.type === 'status_changed' ? (
                    <div className="store-order-timeline-body">
                      <p>
                        Estado:{' '}
                        {event.status ? (
                          <span className={orderStatusClass(event.status)}>
                            {orderStatusLabel(event.status)}
                          </span>
                        ) : (
                          '—'
                        )}
                      </p>
                      {event.message ? <p className="muted">{event.message}</p> : null}
                    </div>
                  ) : null}
                  {event.type === 'notification_sent' ? (
                    <p className="store-order-timeline-body">
                      Aviso enviado por {channelLabel(event.channel)}
                    </p>
                  ) : null}
                  {event.type === 'notification_failed' ? (
                    <div className="store-order-timeline-body">
                      <p className="form-error" role="status">
                        No se pudo avisar por {channelLabel(event.channel)}
                        {event.message ? `: ${event.message}` : '.'}
                      </p>
                      {event.notifyEvent && isOrderNotifyEvent(event.notifyEvent) ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={Boolean(notifyBusy)}
                          onClick={() => {
                            const notifyEvent = event.notifyEvent
                            if (!notifyEvent || !isOrderNotifyEvent(notifyEvent)) return
                            void resendNotify(notifyEvent, event.id)
                          }}
                        >
                          {notifyBusy === event.id ? 'Reenviando…' : 'Reenviar'}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ol>
        )}
      </section>

      <Modal
        open={cancelOpen}
        title="Motivo de cancelación"
        onClose={() => {
          if (!cancelling) setCancelOpen(false)
        }}
      >
        <form className="store-form" onSubmit={(event) => void onCancelSubmit(event)}>
          <p className="modal-message">
            {needsRefundNotice(order.status)
              ? 'El dinero no se reintegra solo: hacelo desde Mercado Pago si corresponde.'
              : 'Se devolverá el stock de los ítems del pedido.'}
          </p>
          <label className="field">
            <span>Motivo (opcional)</span>
            <textarea
              className="textarea"
              rows={3}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Ej. el cliente se arrepintió"
            />
          </label>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={cancelling}
              onClick={() => setCancelOpen(false)}
            >
              Volver
            </button>
            <button type="submit" className="btn btn-danger" disabled={cancelling}>
              {cancelling ? 'Cancelando…' : 'Cancelar pedido'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={shipModalOpen}
        title={shipModalMode === 'edit' ? 'Editar seguimiento' : 'Marcar como enviado'}
        onClose={() => {
          if (!shipSaving) setShipModalOpen(false)
        }}
      >
        <form className="store-form" onSubmit={(event) => void onShipSubmit(event)}>
          {shipModalMode === 'ship' ? (
            <p className="modal-message">{notifyConfirmMessage('shipped', store)}</p>
          ) : null}
          <label className="field">
            <span>Código de seguimiento (opcional)</span>
            <div className="control">
              <input
                type="text"
                value={trackingCode}
                onChange={(e) => setTrackingCode(e.target.value)}
                maxLength={100}
                placeholder="Ej. 1234567890"
              />
            </div>
          </label>
          <label className="field">
            <span>Link de seguimiento (opcional)</span>
            <div className="control">
              <input
                type="url"
                value={trackingUrl}
                onChange={(e) => setTrackingUrl(e.target.value)}
                maxLength={500}
                placeholder="https://"
              />
            </div>
          </label>
          {shipModalMode === 'ship' ? (
            <label className="field">
              <span>Nota interna (opcional)</span>
              <textarea
                className="textarea"
                rows={3}
                value={shipNote}
                onChange={(e) => setShipNote(e.target.value)}
                maxLength={500}
                placeholder="Visible solo en el historial del panel"
              />
            </label>
          ) : null}
          {shipError ? (
            <p className="form-error" role="alert">
              {shipError}
            </p>
          ) : null}
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={shipSaving}
              onClick={() => setShipModalOpen(false)}
            >
              Volver
            </button>
            <button type="submit" className="btn btn-ink" disabled={shipSaving || statusBusy}>
              {shipSaving || statusBusy
                ? 'Guardando…'
                : shipModalMode === 'edit'
                  ? 'Guardar'
                  : 'Marcar como enviado'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
