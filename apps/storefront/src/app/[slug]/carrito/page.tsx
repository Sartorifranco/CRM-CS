import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { CartClient } from '@/components/CartClient';
import { StoreShell } from '@/components/StoreShell';
import { getStore } from '@/lib/api-server';

type Props = {
  params: Promise<{ slug: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const store = await getStore(slug);
  if (!store) return { title: 'Carrito' };
  return { title: `Carrito · ${store.name}` };
}

export default async function CartPage({ params }: Props) {
  const { slug } = await params;
  const store = await getStore(slug);
  if (!store) notFound();

  return (
    <StoreShell slug={slug} storeName={store.name}>
      <h1 className="h1">Carrito</h1>
      <div style={{ marginTop: 20 }}>
        <CartClient slug={slug} currency={store.currency} />
      </div>
    </StoreShell>
  );
}
