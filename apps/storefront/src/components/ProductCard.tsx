import Link from 'next/link';
import { formatPrice, mediaUrl } from '@/lib/format';
import type { ProductListItem } from '@/lib/types';

type Props = {
  slug: string;
  product: ProductListItem;
  currency: string;
};

export function ProductCard({ slug, product, currency }: Props) {
  const img = mediaUrl(product.imageUrl);
  const varies = product.priceFrom !== product.priceTo;

  return (
    <Link className="product-card" href={`/${slug}/p/${product.slug}`}>
      <div className="product-thumb">
        {img ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={img} alt="" loading="lazy" />
        ) : (
          <div className="product-thumb-empty">Sin imagen</div>
        )}
      </div>
      <div>
        <div className="product-card-name">{product.name}</div>
        <div className="price">
          {varies ? <span className="price-from">Desde</span> : null}
          {formatPrice(product.priceFrom, currency)}
          {product.compareAtPrice != null && product.compareAtPrice > product.priceFrom ? (
            <span className="price-compare">
              {formatPrice(product.compareAtPrice, currency)}
            </span>
          ) : null}
        </div>
        {!product.available ? <span className="badge-oos">Sin stock</span> : null}
      </div>
    </Link>
  );
}
