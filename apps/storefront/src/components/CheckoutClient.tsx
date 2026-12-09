'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { ApiError, checkout, quoteCart } from '@/lib/api-client';
import { clearCart, readCart } from '@/lib/cart';
import { formatPrice } from '@/lib/format';
import type { CartQuote, ShippingMethod, Store } from '@/lib/types';

type Props = {
  store: Store;
};

type FieldErrors = Partial<Record<string, string>>;

function isEmail(v: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

export function CheckoutClient({ store }: Props) {
  const slug = store.slug;
  const [quote, setQuote] = useState<CartQuote | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [oosIds, setOosIds] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const defaultMethod: ShippingMethod | null = store.pickupEnabled
    ? 'pickup'
    : store.shippingEnabled
      ? 'shipping'
      : null;
  const [method, setMethod] = useState<ShippingMethod | null>(defaultMethod);
  const [street, setStreet] = useState('');
  const [city, setCity] = useState('');
  const [province, setProvince] = useState('');
  const [postalCode, setPostalCode] = useState('');
  const [notes, setNotes] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const local = readCart(slug);
        if (local.length === 0) {
          if (!cancelled) setQuote({ items: [], subtotal: 0 });
          return;
        }
        const result = await quoteCart(slug, local);
        if (!cancelled) setQuote(result);
      } catch {
        if (!cancelled) setFormError('No se pudo cargar el resumen del carrito.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug]);

  const shippingCost = useMemo(() => {
    if (method === 'shipping') return store.shippingCost ?? 0;
    return 0;
  }, [method, store.shippingCost]);

  const total = (quote?.subtotal ?? 0) + shippingCost;
  const availableItems = (quote?.items ?? []).filter((i) => i.available && i.quantity > 0);

  function validate(): boolean {
    const errs: FieldErrors = {};
    if (!name.trim()) errs.name = 'Ingresá tu nombre';
    if (!email.trim() || !isEmail(email.trim())) errs.email = 'Ingresá un email válido';
    if (!phone.trim() || phone.trim().length < 6) errs.phone = 'Ingresá un teléfono válido';
    if (!method) errs.method = 'Elegí un método de entrega';
    if (method === 'shipping') {
      if (!street.trim()) errs.street = 'Ingresá la calle y número';
      if (!city.trim()) errs.city = 'Ingresá la ciudad';
      if (!province.trim()) errs.province = 'Ingresá la provincia';
      if (!postalCode.trim()) errs.postalCode = 'Ingresá el código postal';
    }
    setFieldErrors(errs);
    return Object.keys(errs).length === 0;
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setOosIds([]);
    if (!store.paymentsEnabled) return;
    if (!validate()) return;
    if (availableItems.length === 0) {
      setFormError('Tu carrito está vacío o sin stock.');
      return;
    }
    if (!method) return;

    setSubmitting(true);
    try {
      const result = await checkout(slug, {
        items: availableItems.map((i) => ({
          variantId: i.variantId,
          quantity: i.quantity,
        })),
        buyer: {
          name: name.trim(),
          email: email.trim(),
          phone: phone.trim(),
        },
        shippingMethod: method,
        shippingAddress:
          method === 'shipping'
            ? {
                street: street.trim(),
                city: city.trim(),
                province: province.trim(),
                postalCode: postalCode.trim(),
                notes: notes.trim() || undefined,
              }
            : undefined,
      });
      clearCart(slug);
      window.location.href = result.paymentUrl;
    } catch (err) {
      if (err instanceof ApiError) {
        const code = err.body.error;
        if (err.status === 409 && code === 'out_of_stock') {
          setOosIds(err.body.items || []);
          setFormError('Algunos productos se quedaron sin stock. Volvé al carrito para corregirlos.');
        } else if (err.status === 409 && code === 'payments_not_configured') {
          setFormError('Esta tienda todavía no acepta pagos online.');
        } else if (err.status === 400 && code === 'shipping_not_available') {
          setFormError('Ese método de entrega no está disponible.');
        } else if (err.status === 429) {
          setFormError('Demasiados intentos. Esperá un momento y probá de nuevo.');
        } else if (err.status === 502 && code === 'payment_provider_error') {
          setFormError('Hubo un problema con Mercado Pago. Probá de nuevo en unos minutos.');
        } else {
          setFormError(err.body.message || 'No se pudo crear el pedido.');
        }
      } else {
        setFormError('No se pudo crear el pedido.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) return <p className="muted">Cargando checkout…</p>;

  if (!quote || availableItems.length === 0) {
    return (
      <div className="empty-state">
        <p>No hay productos para pagar.</p>
        <p style={{ marginTop: 12 }}>
          <Link className="btn btn-ghost btn-sm" href={`/${slug}/carrito`}>
            Ir al carrito
          </Link>
        </p>
      </div>
    );
  }

  if (!store.paymentsEnabled) {
    return (
      <div className="alert alert-info">
        <strong>Esta tienda todavía no acepta pagos online.</strong>
        <p style={{ margin: '8px 0 0' }}>
          Si querés comprar, contactá a la tienda
          {store.contactEmail ? (
            <>
              {' '}
              por email a <a href={`mailto:${store.contactEmail}`}>{store.contactEmail}</a>
            </>
          ) : null}
          {store.contactPhone ? (
            <>
              {store.contactEmail ? ' o' : ''} por teléfono al {store.contactPhone}
            </>
          ) : null}
          {!store.contactEmail && !store.contactPhone ? '.' : '.'}
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="form-stack" style={{ maxWidth: '100%' }}>
      {formError ? (
        <div className="alert alert-error">
          {formError}
          {oosIds.length > 0 ? (
            <div style={{ marginTop: 10 }}>
              <Link className="btn btn-ghost btn-sm" href={`/${slug}/carrito`}>
                Volver al carrito
              </Link>
            </div>
          ) : null}
        </div>
      ) : null}

      <section>
        <h2 className="h2">Tus datos</h2>
        <div className="form-stack">
          <div className="field">
            <label htmlFor="name">Nombre y apellido</label>
            <input
              id="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="name"
            />
            {fieldErrors.name ? <div className="field-error">{fieldErrors.name}</div> : null}
          </div>
          <div className="field">
            <label htmlFor="email">Email</label>
            <input
              id="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
            />
            {fieldErrors.email ? <div className="field-error">{fieldErrors.email}</div> : null}
          </div>
          <div className="field">
            <label htmlFor="phone">Teléfono</label>
            <input
              id="phone"
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              autoComplete="tel"
            />
            {fieldErrors.phone ? <div className="field-error">{fieldErrors.phone}</div> : null}
          </div>
        </div>
      </section>

      <section>
        <h2 className="h2">Entrega</h2>
        <div className="form-stack">
          {store.pickupEnabled ? (
            <label className={`radio-card${method === 'pickup' ? ' selected' : ''}`}>
              <input
                type="radio"
                name="shipping"
                checked={method === 'pickup'}
                onChange={() => setMethod('pickup')}
              />
              <div>
                <strong>Retiro en el local</strong>
                <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                  {store.pickupAddress || 'Sin dirección cargada'}
                </div>
                <div className="price" style={{ marginTop: 6 }}>
                  Sin costo
                </div>
              </div>
            </label>
          ) : null}
          {store.shippingEnabled ? (
            <label className={`radio-card${method === 'shipping' ? ' selected' : ''}`}>
              <input
                type="radio"
                name="shipping"
                checked={method === 'shipping'}
                onChange={() => setMethod('shipping')}
              />
              <div>
                <strong>Envío a domicilio</strong>
                <div className="price" style={{ marginTop: 6 }}>
                  {formatPrice(store.shippingCost ?? 0, store.currency)}
                </div>
              </div>
            </label>
          ) : null}
          {fieldErrors.method ? <div className="field-error">{fieldErrors.method}</div> : null}
        </div>

        {method === 'shipping' ? (
          <div className="form-stack" style={{ marginTop: 14 }}>
            <div className="field">
              <label htmlFor="street">Calle y número</label>
              <input id="street" value={street} onChange={(e) => setStreet(e.target.value)} />
              {fieldErrors.street ? <div className="field-error">{fieldErrors.street}</div> : null}
            </div>
            <div className="field">
              <label htmlFor="city">Ciudad</label>
              <input id="city" value={city} onChange={(e) => setCity(e.target.value)} />
              {fieldErrors.city ? <div className="field-error">{fieldErrors.city}</div> : null}
            </div>
            <div className="field">
              <label htmlFor="province">Provincia</label>
              <input
                id="province"
                value={province}
                onChange={(e) => setProvince(e.target.value)}
              />
              {fieldErrors.province ? (
                <div className="field-error">{fieldErrors.province}</div>
              ) : null}
            </div>
            <div className="field">
              <label htmlFor="postalCode">Código postal</label>
              <input
                id="postalCode"
                value={postalCode}
                onChange={(e) => setPostalCode(e.target.value)}
              />
              {fieldErrors.postalCode ? (
                <div className="field-error">{fieldErrors.postalCode}</div>
              ) : null}
            </div>
            <div className="field">
              <label htmlFor="notes">Notas (opcional)</label>
              <textarea
                id="notes"
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>
          </div>
        ) : null}
      </section>

      <section>
        <h2 className="h2">Resumen</h2>
        <div className="summary-box" style={{ marginTop: 0 }}>
          {availableItems.map((item) => (
            <div className="summary-row" key={item.variantId}>
              <span>
                {item.productName}
                {item.variantLabel ? ` · ${item.variantLabel}` : ''} × {item.quantity}
              </span>
              <span>{formatPrice(item.lineTotal, store.currency)}</span>
            </div>
          ))}
          <div className="summary-row">
            <span>Subtotal</span>
            <span>{formatPrice(quote.subtotal, store.currency)}</span>
          </div>
          <div className="summary-row">
            <span>Envío</span>
            <span>
              {method === 'shipping'
                ? formatPrice(shippingCost, store.currency)
                : 'Sin costo'}
            </span>
          </div>
          <div className="summary-row total">
            <span>Total</span>
            <span>{formatPrice(total, store.currency)}</span>
          </div>
        </div>
      </section>

      <button type="submit" className="btn btn-forest" disabled={submitting}>
        {submitting ? 'Creando pedido…' : 'Pagar con Mercado Pago'}
      </button>
    </form>
  );
}
