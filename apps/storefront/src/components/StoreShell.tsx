import { StoreFooter } from './StoreFooter';
import { StoreHeader } from './StoreHeader';

type Props = {
  slug: string;
  storeName: string;
  initialQuery?: string;
  children: React.ReactNode;
};

export function StoreShell({ slug, storeName, initialQuery, children }: Props) {
  return (
    <div className="shell">
      <StoreHeader slug={slug} storeName={storeName} initialQuery={initialQuery} />
      <main className="shell-main">{children}</main>
      <StoreFooter />
    </div>
  );
}
