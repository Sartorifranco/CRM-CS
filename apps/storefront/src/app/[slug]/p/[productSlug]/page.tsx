import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { ProductGallery } from '@/components/ProductGallery';
import { ProductPurchase } from '@/components/ProductPurchase';
import { StoreShell } from '@/components/StoreShell';
import { getProduct, getStore } from '@/lib/api-server';
import { mediaUrl } from '@/lib/format';

type Props = {
  params: Promise<{ slug: string; productSlug: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, productSlug } = await params;
  const [store, product] = await Promise.all([getStore(slug), getProduct(slug, productSlug)]);
  if (!store || !product) return { title: 'Producto no encontrado' };

  const og = mediaUrl(product.images[0]);
  return {
    title: `${product.name} · ${store.name}`,
    description: product.description?.slice(0, 160) || undefined,
    openGraph: {
      title: product.name,
      description: product.description?.slice(0, 160) || undefined,
      images: og ? [{ url: og }] : undefined,
    },
  };
}

export default async function ProductPage({ params }: Props) {
  const { slug, productSlug } = await params;
  const store = await getStore(slug);
  if (!store) notFound();

  const product = await getProduct(slug, productSlug);
  if (!product) notFound();

  return (
    <StoreShell slug={slug} storeName={store.name}>
      <div className="product-layout">
        <ProductGallery images={product.images} alt={product.name} />
        <div>
          {product.category ? (
            <div className="muted" style={{ fontSize: 13, marginBottom: 6 }}>
              {product.category.name}
            </div>
          ) : null}
          <h1 className="h1">{product.name}</h1>
          <ProductPurchase slug={slug} product={product} currency={store.currency} />
          {product.description ? (
            <div className="product-desc">{product.description}</div>
          ) : null}
        </div>
      </div>
    </StoreShell>
  );
}
