import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { ProductCard } from '@/components/ProductCard';
import { StoreShell } from '@/components/StoreShell';
import { getProducts, getStore } from '@/lib/api-server';

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ q?: string; categoria?: string; page?: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const store = await getStore(slug);
  if (!store) return { title: 'Tienda no encontrada' };
  return { title: store.name };
}

export default async function StoreHomePage({ params, searchParams }: Props) {
  const { slug } = await params;
  const sp = await searchParams;
  const store = await getStore(slug);
  if (!store) notFound();

  const q = (sp.q || '').trim();
  const categoria = (sp.categoria || '').trim();
  const page = Math.max(1, Number(sp.page) || 1);

  const list = await getProducts(slug, {
    search: q || undefined,
    categoryId: categoria || undefined,
    page,
  });

  const totalPages = Math.max(1, Math.ceil(list.total / list.pageSize));

  function pageHref(p: number): string {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (categoria) params.set('categoria', categoria);
    if (p > 1) params.set('page', String(p));
    const qs = params.toString();
    return `/${slug}${qs ? `?${qs}` : ''}`;
  }

  return (
    <StoreShell slug={slug} storeName={store.name} initialQuery={q}>
      <div className="chips">
        <Link
          href={q ? `/${slug}?q=${encodeURIComponent(q)}` : `/${slug}`}
          className={`chip${!categoria ? ' active' : ''}`}
        >
          Todas
        </Link>
        {store.categories.map((cat) => {
          const params = new URLSearchParams();
          if (q) params.set('q', q);
          params.set('categoria', cat.id);
          return (
            <Link
              key={cat.id}
              href={`/${slug}?${params.toString()}`}
              className={`chip${categoria === cat.id ? ' active' : ''}`}
            >
              {cat.name}
            </Link>
          );
        })}
      </div>

      {list.products.length === 0 ? (
        <div className="empty-state">
          {q || categoria
            ? 'No encontramos productos con esos filtros.'
            : 'Todavía no hay productos publicados.'}
        </div>
      ) : (
        <div className="product-grid">
          {list.products.map((product) => (
            <ProductCard
              key={product.id}
              slug={slug}
              product={product}
              currency={store.currency}
            />
          ))}
        </div>
      )}

      {totalPages > 1 ? (
        <div className="pagination">
          {page > 1 ? (
            <Link className="btn btn-ghost btn-sm" href={pageHref(page - 1)}>
              Anterior
            </Link>
          ) : (
            <span />
          )}
          <span className="muted">
            Página {page} de {totalPages}
          </span>
          {page < totalPages ? (
            <Link className="btn btn-ghost btn-sm" href={pageHref(page + 1)}>
              Siguiente
            </Link>
          ) : (
            <span />
          )}
        </div>
      ) : null}
    </StoreShell>
  );
}
