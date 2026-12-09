# Arquitectura de plataforma Kora (multi-producto)

Decisiones tomadas el 2026-11-20. Kora es la plataforma; **Kora CRM**, **Kora E-commerce** y
**Kora Tickets** son productos que cada empresa (tenant) contrata por separado o en combos. Orden de
construcción: núcleo de plataforma → E-commerce → Tickets.

## 1. Núcleo de plataforma

### Productos contratados (entitlements)
- `enum Product { crm ecommerce tickets }`.
- `model TenantProduct { tenantId, product, status (trialing | active | past_due | canceled),
  trialEndsAt?, createdAt }` con `@@unique([tenantId, product])`. Es la fuente de verdad de qué
  productos puede usar una empresa.
- Al registrarse, la empresa elige con qué producto arranca (prueba gratis de 14 días de ese
  producto). Puede sumar otros desde Configuración → Productos.
- Los tenants que ya existen quedan con `crm` activo (migración de datos).

### Guarda de acceso por producto
- Cada ruta de backend de un producto se registra con un `preHandler` `requireProduct('ecommerce')`
  que devuelve `403 { error: 'product_not_enabled' }` si el tenant no lo tiene activo o en prueba.
- Las piezas compartidas (contactos, canales, motor de IA, equipo, auditoría, facturación) no llevan
  guarda: las usan todos los productos.

### Facturación por producto y combos
- Hoy `Subscription` es una sola por tenant. Pasa a ser una suscripción de Stripe por tenant con
  **varios ítems** (un precio por producto contratado), o un precio de combo.
- Catálogo de precios en Stripe: un precio mensual por producto (`crm_starter`, `crm_pro`,
  `ecommerce_starter`, ...) y precios de combo (`combo_crm_ecommerce`, ...) con descuento.
- El webhook de Stripe sincroniza `TenantProduct.status` según los ítems de la suscripción.
- Precios concretos: a definir con el usuario antes de crearlos en Stripe.

### Organización del código
- Backend: `apps/backend/src/platform/` (tenant, usuarios, facturación, productos, auditoría),
  `apps/backend/src/shared/` (contactos, canales, IA) y `apps/backend/src/products/<producto>/`
  (rutas, servicios y workers propios de cada producto). Lo existente del CRM se mueve de a poco a
  `products/crm` sin romper rutas (no es requisito moverlo todo de una vez).
- Frontend (panel de administración): un **selector de productos** arriba de la barra lateral; cada
  producto tiene su grupo de navegación y sus rutas con prefijo (`/crm/...`, `/tienda/...`,
  `/tickets/...`). Las rutas actuales del CRM se redirigen a `/crm/...`.
- Tienda pública (lo que ven los compradores): app aparte `apps/storefront` (ver abajo).

## 2. Kora E-commerce

### Modelo de datos (todas las tablas con `tenantId`)
- `Store` (una por tenant al inicio): nombre, `slug` único, logo, colores, moneda, datos de
  contacto, estado (borrador / publicada).
- `ProductCategory`, `CatalogProduct` (nombre, descripción, slug, estado, categoría),
  `ProductVariant` (SKU, precio, precio tachado, atributos como talle/color, stock),
  `ProductImage`.
- `Cart` / `CartItem` (carrito del comprador, anónimo con token o ligado a un `Contact`).
- `Order` (número correlativo por tienda, estado: pendiente de pago → pagado → preparando → enviado
  → entregado / cancelado), `OrderItem` (copia de nombre, SKU y precio al momento de comprar).
- `StockMovement` (cada cambio de stock con motivo: venta, ajuste manual, cancelación,
  sincronización externa) para auditar el inventario.
- Comprador = `Contact` compartido de la plataforma: el que compra en la tienda aparece también en
  el CRM y en Tickets si la empresa los tiene.

### Pagos
- Mercado Pago con la cuenta **propia de cada tienda** (ya existe `PaymentIntegration` por tenant).
  Checkout Pro: se crea la preferencia, el comprador paga en Mercado Pago y un webhook confirma el
  pago y pasa el pedido a "pagado". El dinero va directo al comerciante; Kora no lo toca.

### Imágenes
- Al principio en un volumen de disco del propio servidor (gratis), detrás de una interfaz de
  almacenamiento, para pasar a un almacenamiento de objetos (S3 compatible) cuando haga falta sin
  tocar el resto del código.

### Tienda pública (`apps/storefront`)
- Tiene que poder indexarse en Google, así que se renderiza del lado del servidor: **Next.js**
  (sigue siendo React + Node, coherente con el stack).
- Multi-tienda por dirección: mientras no haya dominio propio de Kora, por ruta
  (`/t/<slug>`); cuando lo haya, subdominio (`<slug>.kora...`) y después dominio propio de cada
  comerciante.
- Diseño basado en el mismo lenguaje visual de `docs/design/kora-mockup.html`, con los colores y el
  logo de cada tienda.

### Fases
- **E1 — Catálogo y stock (panel):** tienda, categorías, productos, variantes, imágenes, stock y
  movimientos.
- **E2 — Tienda pública y checkout:** `apps/storefront`, listado, ficha de producto, carrito,
  checkout con Mercado Pago, creación del pedido y descuento de stock al pagar.
- **E3 — Gestión de pedidos:** estados, envíos (retiro / envío con costo fijo al principio),
  avisos al comprador por email o WhatsApp usando los canales que ya existen.
- **E4 — Personalización y dominio:** temas, logo, colores, páginas (contacto, políticas), dominio
  propio.
- **E5 — Integraciones e IA:** importar catálogo desde Tiendanube / Mercado Libre, sincronizar stock
  con ERPs (API pública de Kora + webhooks), y la IA vendiendo en el chat web de la tienda con el
  catálogo real.

## 3. Kora Tickets (después de E-commerce)
Tickets con número, prioridad, categoría, SLA, estados y asignación; convertir una conversación en
ticket; portal del cliente para ver sus tickets. Reusa canales, contactos, IA y auditoría.
