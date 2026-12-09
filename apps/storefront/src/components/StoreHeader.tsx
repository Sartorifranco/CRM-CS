'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { cartCount } from '@/lib/cart';

type Props = {
  slug: string;
  storeName: string;
  initialQuery?: string;
};

export function StoreHeader({ slug, storeName, initialQuery = '' }: Props) {
  const [count, setCount] = useState(0);

  useEffect(() => {
    const refresh = () => setCount(cartCount(slug));
    refresh();
    const onChange = (e: Event) => {
      const detail = (e as CustomEvent<{ slug: string }>).detail;
      if (!detail || detail.slug === slug) refresh();
    };
    window.addEventListener('kora-cart-change', onChange);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('kora-cart-change', onChange);
      window.removeEventListener('storage', refresh);
    };
  }, [slug]);

  return (
    <header className="store-header">
      <div className="store-header-inner">
        <div className="store-name">
          <Link href={`/${slug}`}>{storeName}</Link>
        </div>
        <form className="search-form" action={`/t/${slug}`} method="get">
          <label className="sr-only" htmlFor="q">
            Buscar productos
          </label>
          <input
            id="q"
            name="q"
            type="search"
            placeholder="Buscar productos…"
            defaultValue={initialQuery}
          />
          <button type="submit" className="btn-sm">
            Buscar
          </button>
        </form>
        <Link className="cart-link" href={`/${slug}/carrito`}>
          Carrito
          {count > 0 ? <span className="cart-badge">{count}</span> : null}
        </Link>
      </div>
    </header>
  );
}
