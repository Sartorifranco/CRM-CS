import type { CartLine } from './types';

const PREFIX = 'kora-cart:';

function key(slug: string): string {
  return `${PREFIX}${slug}`;
}

export function readCart(slug: string): CartLine[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(key(slug));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (line): line is CartLine =>
          !!line &&
          typeof line === 'object' &&
          typeof (line as CartLine).variantId === 'string' &&
          typeof (line as CartLine).quantity === 'number' &&
          (line as CartLine).quantity > 0,
      )
      .map((line) => ({
        variantId: line.variantId,
        quantity: Math.floor(line.quantity),
      }));
  } catch {
    return [];
  }
}

export function writeCart(slug: string, items: CartLine[]): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(key(slug), JSON.stringify(items));
  window.dispatchEvent(new CustomEvent('kora-cart-change', { detail: { slug } }));
}

export function cartCount(slug: string): number {
  return readCart(slug).reduce((sum, line) => sum + line.quantity, 0);
}

export function addToCart(slug: string, variantId: string, quantity: number): void {
  const items = readCart(slug);
  const existing = items.find((l) => l.variantId === variantId);
  if (existing) {
    existing.quantity += quantity;
  } else {
    items.push({ variantId, quantity });
  }
  writeCart(slug, items);
}

export function setCartQuantity(slug: string, variantId: string, quantity: number): void {
  const items = readCart(slug);
  if (quantity <= 0) {
    writeCart(
      slug,
      items.filter((l) => l.variantId !== variantId),
    );
    return;
  }
  const existing = items.find((l) => l.variantId === variantId);
  if (existing) {
    existing.quantity = quantity;
  } else {
    items.push({ variantId, quantity });
  }
  writeCart(slug, items);
}

export function removeFromCart(slug: string, variantId: string): void {
  writeCart(
    slug,
    readCart(slug).filter((l) => l.variantId !== variantId),
  );
}

export function clearCart(slug: string): void {
  writeCart(slug, []);
}
