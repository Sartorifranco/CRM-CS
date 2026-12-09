import type {
  ApiErrorBody,
  CartQuote,
  CheckoutRequest,
  CheckoutResponse,
  OrderDetail,
} from './types';
import { ApiError } from './api-error';

export { ApiError } from './api-error';

/** Cliente del navegador: mismo origen vía nginx → /api/public/... */
async function clientFetch<T>(
  path: string,
  init?: RequestInit & { expectStatus?: number[] },
): Promise<T> {
  const res = await fetch(`/api/public${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });

  const expect = init?.expectStatus ?? [200];
  if (!expect.includes(res.status)) {
    let body: ApiErrorBody = { error: 'unknown' };
    try {
      body = (await res.json()) as ApiErrorBody;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, body);
  }

  return (await res.json()) as T;
}

export async function quoteCart(
  slug: string,
  items: { variantId: string; quantity: number }[],
): Promise<CartQuote> {
  return clientFetch<CartQuote>(`/stores/${encodeURIComponent(slug)}/cart/quote`, {
    method: 'POST',
    body: JSON.stringify({ items }),
  });
}

export async function checkout(
  slug: string,
  body: CheckoutRequest,
): Promise<CheckoutResponse> {
  return clientFetch<CheckoutResponse>(
    `/stores/${encodeURIComponent(slug)}/checkout`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      expectStatus: [201],
    },
  );
}

export async function fetchOrderClient(publicToken: string): Promise<OrderDetail> {
  return clientFetch<OrderDetail>(`/orders/${encodeURIComponent(publicToken)}`);
}
