'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { quoteCart, ApiError } from '@/lib/api-client';
import { clearCart, readCart, removeFromCart, setCartQuantity, writeCart } from '@/lib/cart';
import { formatPrice, mediaUrl } from '@/lib/format';
import type { CartQuote, CartQuoteItem } from '@/lib/types';

type Props = {
  slug: string;
  currency: string;
};

export function CartClient({ slug, currency }: Props) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [quote, setQuote] = useState<CartQuote | null>(null);
  const [changedIds, setChangedIds] = useState<Set<string>>(new Set());
  const prevPricesRef = useRef<Map<string, number>>(new Map());

  async function refresh() {
    const local = readCart(slug);
    setLoading(true);
    setError(null);
    try {
      if (local.length === 0) {
        setQuote({ items: [], subtotal: 0 });
        setChangedIds(new Set());
        prevPricesRef.current = new Map();
        return;
      }

      const result = await quoteCart(slug, local);
      const changed = new Set<string>();
      const returned = new Set(result.items.map((i) => i.variantId));
      const prevPrices = prevPricesRef.current;

      for (const item of result.items) {
        const loc = local.find((l) => l.variantId === item.variantId);
        if (loc && loc.quantity !== item.quantity) changed.add(item.variantId);
        if (!item.available) changed.add(item.variantId);
        const oldPrice = prevPrices.get(item.variantId);
        if (oldPrice != null && oldPrice !== item.unitPrice) changed.add(item.variantId);
      }

      for (const line of local) {
        if (!returned.has(line.variantId)) {
          result.items.push({
            variantId: line.variantId,
            productName: 'Producto no disponible',
            productSlug: '',
            variantLabel: '',
            imageUrl: null,
            unitPrice: 0,
            quantity: line.quantity,
            maxQuantity: 0,
            available: false,
            lineTotal: 0,
          });
          changed.add(line.variantId);
        }
      }

      writeCart(
        slug,
        result.items
          .filter((i) => i.available && i.quantity > 0)
          .map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
      );

      prevPricesRef.current = new Map(result.items.map((i) => [i.variantId, i.unitPrice]));
      setChangedIds(changed);
      setQuote(result);
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.body.message || err.body.error
          : 'No se pudo cotizar el carrito';
      setError(msg);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  function onQty(item: CartQuoteItem, quantity: number) {
    setCartQuantity(slug, item.variantId, quantity);
    void refresh();
  }

  function onRemove(variantId: string) {
    removeFromCart(slug, variantId);
    void refresh();
  }

  if (loading && !quote) {
    return <p className="muted">Cotizando carrito…</p>;
  }

  if (error) {
    return (
      <div className="alert alert-error">
        {error}{' '}
        <button type="button" className="link-danger" onClick={() => void refresh()}>
          Reintentar
        </button>
      </div>
    );
  }

  const items = quote?.items ?? [];
  if (items.length === 0) {
    return (
      <div className="empty-state">
        <p>Tu carrito está vacío.</p>
        <p style={{ marginTop: 12 }}>
          <Link className="btn btn-ghost btn-sm" href={`/${slug}`}>
            Seguir comprando
          </Link>
        </p>
      </div>
    );
  }

  const hasOos = items.some((i) => !i.available);
  const hasChanges = changedIds.size > 0;

  return (
    <div>
      {hasChanges ? (
        <div className="alert alert-warn">
          Algunos productos cambiaron de precio o se quedaron sin stock. Revisá el carrito antes de
          continuar.
        </div>
      ) : null}

      <div className="cart-list">
        {items.map((item) => {
          const img = mediaUrl(item.imageUrl);
          const cls = [
            'cart-item',
            !item.available ? 'oos' : '',
            changedIds.has(item.variantId) ? 'changed' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return (
            <div key={item.variantId} className={cls} data-variant={item.variantId}>
              <div className="cart-item-img">
                {img ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={img} alt="" loading="lazy" />
                ) : null}
              </div>
              <div className="cart-item-meta">
                <h3>
                  {item.productSlug ? (
                    <Link href={`/${slug}/p/${item.productSlug}`}>{item.productName}</Link>
                  ) : (
                    item.productName
                  )}
                </h3>
                {item.variantLabel ? (
                  <div className="muted" style={{ fontSize: 13 }}>
                    {item.variantLabel}
                  </div>
                ) : null}
                <div className="price" style={{ marginTop: 6 }}>
                  {formatPrice(item.unitPrice, currency)}
                </div>
                {!item.available ? <span className="badge-oos">Sin stock</span> : null}
                <div className="cart-item-actions">
                  <label className="sr-only" htmlFor={`qty-${item.variantId}`}>
                    Cantidad
                  </label>
                  <input
                    id={`qty-${item.variantId}`}
                    type="number"
                    min={1}
                    max={Math.max(item.maxQuantity, 1)}
                    value={item.quantity}
                    disabled={!item.available}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      if (!Number.isFinite(n)) return;
                      onQty(item, Math.floor(n));
                    }}
                  />
                  <button
                    type="button"
                    className="link-danger"
                    onClick={() => onRemove(item.variantId)}
                  >
                    Quitar
                  </button>
                </div>
              </div>
              <div className="price" style={{ justifySelf: 'end' }}>
                {formatPrice(item.lineTotal, currency)}
              </div>
            </div>
          );
        })}
      </div>

      <div className="summary-box">
        <div className="summary-row total">
          <span>Subtotal</span>
          <span>{formatPrice(quote?.subtotal ?? 0, currency)}</span>
        </div>
        <div style={{ marginTop: 16, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {hasOos ? (
            <button type="button" className="btn btn-forest" disabled>
              Continuar
            </button>
          ) : (
            <Link className="btn btn-forest" href={`/${slug}/checkout`}>
              Continuar
            </Link>
          )}
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              clearCart(slug);
              void refresh();
            }}
          >
            Vaciar carrito
          </button>
        </div>
        {hasOos ? (
          <p className="muted" style={{ marginTop: 10, fontSize: 13 }}>
            Sacá los productos sin stock para continuar.
          </p>
        ) : null}
      </div>
    </div>
  );
}
