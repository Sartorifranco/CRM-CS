import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { OrderClient } from '@/components/OrderClient';
import { StoreShell } from '@/components/StoreShell';
import { getOrder, getStore } from '@/lib/api-server';

type Props = {
  params: Promise<{ slug: string; publicToken: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, publicToken } = await params;
  const [store, order] = await Promise.all([getStore(slug), getOrder(publicToken)]);
  return {
    title: order ? `Pedido ${order.number}` : store ? `Pedido · ${store.name}` : 'Pedido',
    robots: { index: false, follow: false },
  };
}

export default async function OrderPage({ params }: Props) {
  const { slug, publicToken } = await params;
  const store = await getStore(slug);
  if (!store) notFound();

  const order = await getOrder(publicToken);
  if (!order || order.store.slug !== slug) notFound();

  return (
    <StoreShell slug={slug} storeName={store.name}>
      <h1 className="h1">Tu pedido</h1>
      <div style={{ marginTop: 20 }}>
        <OrderClient initial={order} publicToken={publicToken} />
      </div>
    </StoreShell>
  );
}
