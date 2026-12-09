'use client';

import { useState } from 'react';
import { mediaUrl } from '@/lib/format';

type Props = {
  images: string[];
  alt: string;
};

export function ProductGallery({ images, alt }: Props) {
  const urls = images.map((i) => mediaUrl(i)).filter((u): u is string => !!u);
  const [active, setActive] = useState(0);
  const current = urls[active] || null;

  return (
    <div>
      <div className="gallery-main">
        {current ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={current} alt={alt} />
        ) : (
          <div className="product-thumb-empty">Sin imagen</div>
        )}
      </div>
      {urls.length > 1 ? (
        <div className="gallery-thumbs">
          {urls.map((url, i) => (
            <button
              key={url + i}
              type="button"
              className={`gallery-thumb${i === active ? ' active' : ''}`}
              onClick={() => setActive(i)}
              aria-label={`Imagen ${i + 1}`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={url} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
