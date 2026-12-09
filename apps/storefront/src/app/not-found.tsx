import { StoreFooter } from '@/components/StoreFooter';

export default function NotFound() {
  return (
    <div className="shell">
      <main className="not-found-page">
        <div>
          <h1 className="h1">Esta tienda no existe o todavía no está publicada</h1>
          <p className="muted" style={{ marginTop: 12 }}>
            Revisá el enlace o pedile a la tienda que te lo vuelva a enviar.
          </p>
        </div>
      </main>
      <StoreFooter />
    </div>
  );
}
