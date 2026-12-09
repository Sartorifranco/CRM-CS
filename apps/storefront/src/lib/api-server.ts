import { headers } from 'next/headers';
import type {
  ApiErrorBody,
  ProductDetail,
  ProductListResponse,
  Store,
  OrderDetail,
} from './types';
import { ApiError } from './api-error';

export { ApiError } from './api-error';

function backendBase(): string {
  const url = process.env.BACKEND_INTERNAL_URL;
  if (!url) {
    throw new Error('BACKEND_INTERNAL_URL no está configurada');
  }
  return url.replace(/\/$/, '');
}

async function forwardedFor(): Promise<string | null> {
  const h = await headers();
  return h.get('x-forwarded-for') || h.get('x-real-ip');
}

async function serverFetch<T>(
  path: string,
  init?: RequestInit & { expectStatus?: number[] },
): Promise<T> {
  const xff = await forwardedFor();
  const res = await fetch(`${backendBase()}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(xff ? { 'x-forwarded-for': xff } : {}),
      ...(init?.headers || {}),
    },
    cache: 'no-store',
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

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function getStore(slug: string): Promise<Store | null> {
  try {
    return await serverFetch<Store>(`/public/stores/${encodeURIComponent(slug)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function getProducts(
  slug: string,
  opts: { categoryId?: string; search?: string; page?: number } = {},
): Promise<ProductListResponse> {
  const params = new URLSearchParams();
  if (opts.categoryId) params.set('categoryId', opts.categoryId);
  if (opts.search) params.set('search', opts.search);
  if (opts.page && opts.page > 1) params.set('page', String(opts.page));
  const qs = params.toString();
  return serverFetch<ProductListResponse>(
    `/public/stores/${encodeURIComponent(slug)}/products${qs ? `?${qs}` : ''}`,
  );
}

export async function getProduct(
  slug: string,
  productSlug: string,
): Promise<ProductDetail | null> {
  try {
    return await serverFetch<ProductDetail>(
      `/public/stores/${encodeURIComponent(slug)}/products/${encodeURIComponent(productSlug)}`,
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function getOrder(publicToken: string): Promise<OrderDetail | null> {
  try {
    return await serverFetch<OrderDetail>(
      `/public/orders/${encodeURIComponent(publicToken)}`,
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}
