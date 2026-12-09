import type {
  CatalogProductStatus,
  Prisma,
  ProductCategory,
  ProductImage,
  ProductVariant,
  StockMovement,
  Store,
  StoreStatus,
} from '@prisma/client';

export type StoreDto = {
  id: string;
  name: string;
  slug: string;
  currency: string;
  contactEmail: string | null;
  contactPhone: string | null;
  status: StoreStatus;
  pickupEnabled: boolean;
  pickupAddress: string | null;
  shippingEnabled: boolean;
  shippingCost: number;
  notifyEmail: boolean;
  notifyWhatsApp: boolean;
  createdAt: string;
  updatedAt: string;
};

export type VariantDto = {
  id: string;
  sku: string;
  price: number;
  compareAtPrice: number | null;
  attributes: Record<string, string>;
  stock: number;
  position: number;
};

export type ImageDto = {
  id: string;
  url: string;
  position: number;
};

export type ProductDto = {
  id: string;
  name: string;
  slug: string;
  description: string;
  status: CatalogProductStatus;
  category: { id: string; name: string } | null;
  variants: VariantDto[];
  images: ImageDto[];
  createdAt: string;
  updatedAt: string;
};

export type ProductSummaryDto = {
  id: string;
  name: string;
  slug: string;
  status: CatalogProductStatus;
  category: { id: string; name: string } | null;
  variantCount: number;
  totalStock: number;
  priceFrom: number;
  priceTo: number;
  imageUrl: string | null;
  updatedAt: string;
};

function money(value: Prisma.Decimal | number): number {
  return typeof value === 'number' ? value : Number(value);
}

export function attributesFromJson(value: Prisma.JsonValue): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string') {
      out[key] = raw;
    }
  }
  return out;
}

export function mediaUrl(storageKey: string): string {
  return `/media/${storageKey}`;
}

export function serializeStore(row: Store): StoreDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    currency: row.currency,
    contactEmail: row.contactEmail,
    contactPhone: row.contactPhone,
    status: row.status,
    pickupEnabled: row.pickupEnabled,
    pickupAddress: row.pickupAddress,
    shippingEnabled: row.shippingEnabled,
    shippingCost: money(row.shippingCost),
    notifyEmail: row.notifyEmail,
    notifyWhatsApp: row.notifyWhatsApp,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeVariant(row: ProductVariant): VariantDto {
  return {
    id: row.id,
    sku: row.sku,
    price: money(row.price),
    compareAtPrice: row.compareAtPrice === null ? null : money(row.compareAtPrice),
    attributes: attributesFromJson(row.attributes),
    stock: row.stock,
    position: row.position,
  };
}

export function serializeImage(row: ProductImage): ImageDto {
  return {
    id: row.id,
    url: mediaUrl(row.storageKey),
    position: row.position,
  };
}

type ProductWithRelations = {
  id: string;
  name: string;
  slug: string;
  description: string;
  status: CatalogProductStatus;
  createdAt: Date;
  updatedAt: Date;
  category: Pick<ProductCategory, 'id' | 'name'> | null;
  variants: ProductVariant[];
  images: ProductImage[];
};

export function serializeProduct(row: ProductWithRelations): ProductDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    status: row.status,
    category: row.category ? { id: row.category.id, name: row.category.name } : null,
    variants: [...row.variants]
      .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
      .map(serializeVariant),
    images: [...row.images]
      .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
      .map(serializeImage),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeProductSummary(row: {
  id: string;
  name: string;
  slug: string;
  status: CatalogProductStatus;
  updatedAt: Date;
  category: Pick<ProductCategory, 'id' | 'name'> | null;
  variants: Pick<ProductVariant, 'price' | 'stock'>[];
  images: Pick<ProductImage, 'storageKey' | 'position'>[];
}): ProductSummaryDto {
  const prices = row.variants.map((v) => money(v.price));
  const totalStock = row.variants.reduce((sum, v) => sum + v.stock, 0);
  const firstImage = [...row.images].sort((a, b) => a.position - b.position)[0];
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    category: row.category ? { id: row.category.id, name: row.category.name } : null,
    variantCount: row.variants.length,
    totalStock,
    priceFrom: prices.length ? Math.min(...prices) : 0,
    priceTo: prices.length ? Math.max(...prices) : 0,
    imageUrl: firstImage ? mediaUrl(firstImage.storageKey) : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function serializeStockMovement(
  row: StockMovement & {
    user: { id: string; name: string } | null;
    variant: {
      id: string;
      sku: string;
      productId: string;
      product: { name: string };
    };
  },
) {
  return {
    id: row.id,
    delta: row.delta,
    stockAfter: row.stockAfter,
    reason: row.reason,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    user: row.user ? { id: row.user.id, name: row.user.name } : null,
    variant: {
      id: row.variant.id,
      sku: row.variant.sku,
      productId: row.variant.productId,
      productName: row.variant.product.name,
    },
  };
}

/** compareAtPrice null o estrictamente mayor que price. */
export function isValidCompareAtPrice(
  price: number,
  compareAtPrice: number | null | undefined,
): boolean {
  if (compareAtPrice === null || compareAtPrice === undefined) {
    return true;
  }
  return compareAtPrice > price;
}
