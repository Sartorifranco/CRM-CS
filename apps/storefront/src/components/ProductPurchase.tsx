'use client';

import { useMemo, useState } from 'react';
import { addToCart } from '@/lib/cart';
import { formatPrice } from '@/lib/format';
import type { ProductDetail, ProductVariant } from '@/lib/types';

type Props = {
  slug: string;
  product: ProductDetail;
  currency: string;
};

function attributeKeys(variants: ProductVariant[]): string[] {
  const keys = new Set<string>();
  for (const v of variants) {
    for (const k of Object.keys(v.attributes || {})) keys.add(k);
  }
  return Array.from(keys);
}

function valuesFor(variants: ProductVariant[], key: string): string[] {
  const values: string[] = [];
  const seen = new Set<string>();
  for (const v of variants) {
    const val = v.attributes?.[key];
    if (val != null && !seen.has(val)) {
      seen.add(val);
      values.push(val);
    }
  }
  return values;
}

function matchesSelection(
  variant: ProductVariant,
  selection: Record<string, string>,
): boolean {
  return Object.entries(selection).every(
    ([k, v]) => variant.attributes?.[k] === v,
  );
}

function findVariant(
  variants: ProductVariant[],
  selection: Record<string, string>,
  keys: string[],
): ProductVariant | null {
  if (keys.length === 0) return variants[0] ?? null;
  if (keys.some((k) => !selection[k])) return null;
  return variants.find((v) => matchesSelection(v, selection)) ?? null;
}

function isValueAvailable(
  variants: ProductVariant[],
  selection: Record<string, string>,
  key: string,
  value: string,
): boolean {
  const next = { ...selection, [key]: value };
  return variants.some(
    (v) =>
      v.available &&
      v.maxQuantity > 0 &&
      Object.entries(next).every(([k, val]) => v.attributes?.[k] === val),
  );
}

export function ProductPurchase({ slug, product, currency }: Props) {
  const keys = useMemo(() => attributeKeys(product.variants), [product.variants]);
  const showSelector = !(
    product.variants.length === 1 && keys.length === 0
  ) && product.variants.length > 0;

  const [selection, setSelection] = useState<Record<string, string>>(() => {
    const firstAvailable =
      product.variants.find((v) => v.available && v.maxQuantity > 0) ||
      product.variants[0];
    if (!firstAvailable || keys.length === 0) return {};
    return { ...firstAvailable.attributes };
  });
  const [qty, setQty] = useState(1);
  const [toast, setToast] = useState(false);

  const selected = findVariant(product.variants, selection, keys);
  const maxQty = selected?.available ? selected.maxQuantity : 0;
  const canAdd = !!selected && selected.available && maxQty > 0 && qty >= 1 && qty <= maxQty;

  const price = selected?.price ?? product.variants[0]?.price ?? 0;
  const compare =
    selected?.compareAtPrice ?? product.variants[0]?.compareAtPrice ?? null;

  function onAdd() {
    if (!selected || !canAdd) return;
    addToCart(slug, selected.id, qty);
    setToast(true);
    window.setTimeout(() => setToast(false), 2200);
  }

  return (
    <div>
      <div className="price" style={{ fontSize: 22, marginTop: 8 }}>
        {formatPrice(price, currency)}
        {compare != null && compare > price ? (
          <span className="price-compare">{formatPrice(compare, currency)}</span>
        ) : null}
      </div>

      {!selected?.available && selected ? (
        <span className="badge-oos" style={{ marginTop: 10 }}>
          Sin stock
        </span>
      ) : null}

      {showSelector
        ? keys.map((key) => (
            <div className="attr-group" key={key}>
              <div className="attr-label">{key}</div>
              <div className="attr-options">
                {valuesFor(product.variants, key).map((value) => {
                  const available = isValueAvailable(
                    product.variants,
                    selection,
                    key,
                    value,
                  );
                  const isSelected = selection[key] === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      className={`attr-btn${isSelected ? ' selected' : ''}`}
                      disabled={!available && !isSelected}
                      onClick={() =>
                        setSelection((prev) => ({ ...prev, [key]: value }))
                      }
                    >
                      {value}
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        : null}

      <div className="qty-row">
        <label htmlFor="qty">Cantidad</label>
        <input
          id="qty"
          type="number"
          min={1}
          max={Math.max(maxQty, 1)}
          value={qty}
          disabled={maxQty <= 0}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (!Number.isFinite(n)) return;
            setQty(Math.min(Math.max(1, Math.floor(n)), Math.max(maxQty, 1)));
          }}
        />
      </div>

      <button type="button" className="btn btn-forest" disabled={!canAdd} onClick={onAdd}>
        Agregar al carrito
      </button>

      {toast ? <div className="toast">Agregado al carrito</div> : null}
    </div>
  );
}
