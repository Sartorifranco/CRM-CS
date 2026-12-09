import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { CheckoutClient } from '@/components/CheckoutClient';
import { StoreShell } from '@/components/StoreShell';
import { getStore } from '@/lib/api-server';

type Props = {
  params: Promise<{ slug: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const store = await getStore(slug);
  if (!store) return { title: 'Checkout' };
  return { title: `Checkout · ${store.name}` };
}

export default async function CheckoutPage({ params }: Props) {
  const { slug } = await params;
  const store = await getStore(slug);
  if (!store) notFound();

  return (
    <StoreShell slug={slug} storeName={store.name}>
      <h1 className="h1">Checkout</h1>
      <div style={{ marginTop: 20 }}>
        <CheckoutClient store={store} />
      </div>
    </StoreShell>
  );
}
