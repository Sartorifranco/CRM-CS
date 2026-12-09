'use client';

import { useEffect, useState } from 'react';
import { fetchOrderClient } from '@/lib/api-client';
import { formatPrice, ORDER_STATUS_LABEL } from '@/lib/format';
import type { OrderDetail } from '@/lib/types';

type Props = {
  initial: OrderDetail;
  publicToken: string;
};

export function OrderClient({ initial, publicToken }: Props) {
  const [order, setOrder] = useState(initial);

  useEffect(() => {
    let intervalId: number | undefined;

    const fetchAndUpdateOrder = async () => {
      try {
        const next = await fetchOrderClient(publicToken);
        setOrder(next);
        return next.status;
      } catch {
        /* silencioso: reintenta en el próximo tick */
        return order.status;
      }
    };

    if (order.status === 'pending_payment') {
      const started = Date.now();
      const maxMs = 2 * 60 * 1000; // 2 minutos
      intervalId = window.setInterval(async () => {
        if (Date.now() - started > maxMs) {
          window.clearInterval(intervalId);
          return;
        }
        const currentStatus = await fetchAndUpdateOrder();
        if (currentStatus !== 'pending_payment') {
          window.clearInterval(intervalId);
        }
      }, 5000);
    } else if (
      ['paid', 'preparing', 'shipped', 'ready_for_pickup'].includes(order.status)
    ) {
      const handleVisibilityChange = async (event?: Event) => {
        if (document.visibilityState === 'visible') {
          // Al volver a la pestaña, refrescar ya (en el montaje los datos son frescos).
          if (event) void fetchAndUpdateOrder();
          if (!intervalId) {
            // Start polling only if not already running
            intervalId = window.setInterval(async () => {
              const currentStatus = await fetchAndUpdateOrder();
              if (
                !['paid', 'preparing', 'shipped', 'ready_for_pickup'].includes(
                  currentStatus,
                )
              ) {
                window.clearInterval(intervalId);
                intervalId = undefined;
              }
            }, 60000); // Poll every 60 seconds
          }
        } else {
          // Stop polling if tab is not visible
          if (intervalId) {
            window.clearInterval(intervalId);
            intervalId = undefined;
          }
        }
      };

      document.addEventListener('visibilitychange', handleVisibilityChange);
      handleVisibilityChange(); // Run once on mount

      return () => {
        window.clearInterval(intervalId);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
    }

    return () => {
      if (intervalId) {
        window.clearInterval(intervalId);
      }
    };
  }, [order.status, publicToken]);

  const statusLabel = ORDER_STATUS_LABEL[order.status] || order.status;
  const heroClass =
    order.status === 'paid' ||
    order.status === 'preparing' ||
    order.status === 'shipped' ||
    order.status === 'ready_for_pickup' ||
    order.status === 'delivered'
      ? 'paid'
      : order.status === 'cancelled'
        ? 'cancelled'
        : 'pending';

  const statusDisplay =
    order.status === 'paid'
      ? 'Pagado ✓'
      : order.status === 'cancelled'
        ? 'Cancelado'
        : order.status === 'ready_for_pickup'
          ? 'Listo para retirar'
          : statusLabel;

  const formatDate = (isoString: string | null) => {
    if (!isoString) return null;
    return new Date(isoString).toLocaleString('es-AR', {
      dateStyle: 'medium',
      timeZone: 'America/Argentina/Buenos_Aires',
      timeStyle: 'short',
    });
  };

  const isShippedOrDelivered =
    order.status === 'shipped' || order.status === 'delivered';
  const showTracking =
    isShippedOrDelivered && order.trackingCode;
  const showTrackingLink =
    showTracking && order.trackingUrl && order.trackingUrl.startsWith('https://');

  const steps =
    order.shippingMethod === 'pickup'
      ? [
          { label: 'Pagado', dateField: 'paidAt', statusMatch: 'paid' },
          { label: 'Preparando', dateField: 'preparingAt', statusMatch: 'preparing' },
          {
            label: 'Listo para retirar',
            dateField: 'readyAt',
            statusMatch: 'ready_for_pickup',
          },
          { label: 'Entregado', dateField: 'deliveredAt', statusMatch: 'delivered' },
        ]
      : [
          { label: 'Pagado', dateField: 'paidAt', statusMatch: 'paid' },
          { label: 'Preparando', dateField: 'preparingAt', statusMatch: 'preparing' },
          { label: 'Enviado', dateField: 'shippedAt', statusMatch: 'shipped' },
          { label: 'Entregado', dateField: 'deliveredAt', statusMatch: 'delivered' },
        ];

  const getStepStatus = (
    stepStatus: string,
    currentOrderStatus: OrderDetail['status'],
  ) => {
    const orderStatusOrder = [
      'pending_payment',
      'paid',
      'preparing',
      'ready_for_pickup',
      'shipped',
      'delivered',
      'cancelled',
    ];
    const stepIndex = orderStatusOrder.indexOf(stepStatus);
    const currentIndex = orderStatusOrder.indexOf(currentOrderStatus);

    if (stepIndex <= currentIndex) return 'completed'; // Completed if current status is same or further
    return 'pending';
  };

  const isOrderTrackable =
    order.status !== 'pending_payment' && order.status !== 'cancelled';

  return (
    <div>
      <div className={`status-hero ${heroClass}`}>
        <div className="muted" style={{ fontSize: 13 }}>
          Pedido {order.number}
        </div>
        <p className="status-label">{statusDisplay}</p>
        {order.status === 'pending_payment' && order.paymentUrl ? (
          <p style={{ marginTop: 18 }}>
            <a className="btn btn-forest" href={order.paymentUrl}>
              Pagar ahora
            </a>
          </p>
        ) : null}
        {order.status === 'pending_payment' ? (
          <p className="muted" style={{ marginTop: 14, fontSize: 13 }} suppressHydrationWarning>
            Si ya pagaste, esta página se actualiza sola en unos segundos.
          </p>
        ) : null}
        {order.status === 'ready_for_pickup' && order.store.pickupAddress ? (
          <p style={{ marginTop: 14 }}>
            Tu pedido está listo. Podés retirarlo en:
            <strong> {order.store.pickupAddress}</strong>
          </p>
        ) : null}
        {order.status === 'cancelled' && order.cancelledAt ? (
          <p className="muted" style={{ marginTop: 14, fontSize: 13 }} suppressHydrationWarning>
            Pedido cancelado el {formatDate(order.cancelledAt)}.
          </p>
        ) : null}
      </div>

      {isOrderTrackable && order.status !== 'cancelled' && (
        <section style={{ marginBottom: 24 }}>
          <h2 className="h2">Seguimiento</h2>
          <div className="stepper-container">
            {steps.map((step, index) => {
              const stepStatus = getStepStatus(step.statusMatch, order.status);
              const isCurrent = order.status === step.statusMatch;

              const stepDate = order[step.dateField as keyof OrderDetail] as string | null;

              return (
                <div
                  key={step.label}
                  className={`stepper-item ${stepStatus} ${isCurrent ? 'current' : ''}`}
                >
                  <div className="stepper-bubble"></div>
                  <div className="stepper-content">
                    <p className="stepper-label">{step.label}</p>
                    {stepDate && (
                      <p className="stepper-date muted" suppressHydrationWarning>
                        {formatDate(stepDate)}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {showTracking && (
            <div style={{ marginTop: 18 }}>
              <p>
                Código de seguimiento: <strong>{order.trackingCode}</strong>
              </p>
              {showTrackingLink && (
                <p style={{ marginTop: 8 }}>
                  <a
                    className="btn btn-forest"
                    href={order.trackingUrl!}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Seguir envío
                  </a>
                </p>
              )}
            </div>
          )}
        </section>
      )}

      <section style={{ marginBottom: 24 }}>
        <h2 className="h2">Detalle</h2>
        <div className="summary-box" style={{ marginTop: 0 }}>
          {order.items.map((item, i) => (
            <div className="summary-row" key={`${item.productName}-${i}`}>
              <span>
                {item.productName}
                {item.variantLabel ? ` · ${item.variantLabel}` : ''} × {item.quantity}
              </span>
              <span>{formatPrice(item.lineTotal, order.currency)}</span>
            </div>
          ))}
          <div className="summary-row">
            <span>Subtotal</span>
            <span>{formatPrice(order.subtotal, order.currency)}</span>
          </div>
          <div className="summary-row">
            <span>Envío</span>
            <span>
              {order.shippingMethod === 'pickup'
                ? 'Sin costo'
                : formatPrice(order.shippingCost, order.currency)}
            </span>
          </div>
          <div className="summary-row total">
            <span>Total</span>
            <span>{formatPrice(order.total, order.currency)}</span>
          </div>
        </div>
      </section>

      <section style={{ marginBottom: 24 }}>
        <h2 className="h2">Entrega</h2>
        {order.shippingMethod === 'pickup' ? (
          <p>
            Retiro en el local
            {order.store.pickupAddress ? (
              <>
                : <strong>{order.store.pickupAddress}</strong>
              </>
            ) : null}
          </p>
        ) : (
          <div>
            <p>Envío a domicilio</p>
            {order.shippingAddress ? (
              <p className="muted">
                {order.shippingAddress.street}
                <br />
                {order.shippingAddress.city}, {order.shippingAddress.province} (
                {order.shippingAddress.postalCode})
                {order.shippingAddress.notes ? (
                  <>
                    <br />
                    Notas: {order.shippingAddress.notes}
                  </>
                ) : null}
              </p>
            ) : null}
          </div>
        )}
        <p className="muted" style={{ marginTop: 8, fontSize: 13 }}>
          Comprador: {order.buyerName}
        </p>
      </section>

      <section>
        <h2 className="h2">Contacto de la tienda</h2>
        <p>
          <strong>{order.store.name}</strong>
        </p>
        {order.store.contactEmail ? (
          <p>
            <a href={`mailto:${order.store.contactEmail}`}>{order.store.contactEmail}</a>
          </p>
        ) : null}
        {order.store.contactPhone ? <p>{order.store.contactPhone}</p> : null}
      </section>
    </div>
  );
}
