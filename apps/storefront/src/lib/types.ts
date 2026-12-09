export type StoreCategory = {
  id: string;
  name: string;
};

export type Store = {
  name: string;
  slug: string;
  currency: string;
  contactEmail: string | null;
  contactPhone: string | null;
  pickupEnabled: boolean;
  pickupAddress: string | null;
  shippingEnabled: boolean;
  shippingCost: number | null;
  categories: StoreCategory[];
  paymentsEnabled: boolean;
};

export type ProductListItem = {
  id: string;
  name: string;
  slug: string;
  priceFrom: number;
  priceTo: number;
  compareAtPrice: number | null;
  imageUrl: string | null;
  available: boolean;
};

export type ProductListResponse = {
  products: ProductListItem[];
  total: number;
  page: number;
  pageSize: number;
};

export type ProductVariant = {
  id: string;
  attributes: Record<string, string>;
  price: number;
  compareAtPrice: number | null;
  available: boolean;
  maxQuantity: number;
};

export type ProductDetail = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  category: { id: string; name: string } | null;
  images: string[];
  variants: ProductVariant[];
};

export type CartQuoteItem = {
  variantId: string;
  productName: string;
  productSlug: string;
  variantLabel: string;
  imageUrl: string | null;
  unitPrice: number;
  quantity: number;
  maxQuantity: number;
  available: boolean;
  lineTotal: number;
};

export type CartQuote = {
  items: CartQuoteItem[];
  subtotal: number;
};

export type ShippingMethod = 'pickup' | 'shipping';

export type ShippingAddress = {
  street: string;
  city: string;
  province: string;
  postalCode: string;
  notes?: string;
};

export type CheckoutBuyer = {
  name: string;
  email: string;
  phone: string;
};

export type CheckoutRequest = {
  items: { variantId: string; quantity: number }[];
  buyer: CheckoutBuyer;
  shippingMethod: ShippingMethod;
  shippingAddress?: ShippingAddress;
};

export type CheckoutResponse = {
  orderNumber: string;
  publicToken: string;
  paymentUrl: string;
};

export type OrderStatus =
  | 'pending_payment'
  | 'paid'
  | 'preparing'
  | 'ready_for_pickup'
  | 'shipped'
  | 'delivered'
  | 'cancelled';

export type OrderDetail = {
  number: string;
  status: OrderStatus;
  createdAt: string;
  buyerName: string;
  shippingMethod: ShippingMethod;
  shippingAddress: ShippingAddress | null;
  items: {
    productName: string;
    variantLabel: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }[];
  subtotal: number;
  shippingCost: number;
  total: number;
  currency: string;
  paymentUrl: string | null;
  paidAt: string | null;
  preparingAt: string | null;
  shippedAt: string | null;
  readyAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  trackingCode: string | null;
  trackingUrl: string | null;
  store: {
    name: string;
    slug: string;
    contactEmail: string | null;
    contactPhone: string | null;
    pickupAddress: string | null;
  };
};

export type ApiErrorBody = {
  error: string;
  message?: string;
  items?: string[];
};

export type CartLine = {
  variantId: string;
  quantity: number;
};
