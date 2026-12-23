# CRM-CS — Contexto del proyecto

## Qué es
CRM omnicanal multi-empresa de Franco y su socio: **marca y línea de negocio propias**, separadas de
SCHPOS (no es un módulo de SCHPOS) y de Kora (el CRM del repo `crm-omnicanal`, que sigue por su lado).
El nombre comercial todavía no está definido: "CRM-CS" es el nombre de trabajo.

**Primer cliente: Casa Schettini.** Se construye para que lo usen ellos todos los días; cuando funcione
se prepara para vender a otros comercios y empresas. Por eso es multi-empresa desde el día uno (cada
tabla de negocio lleva `tenantId`), aunque al principio haya una sola.

## Origen del código
Arrancó el 2026-12-09 como copia de la rama `claude/estabilizacion` de `crm-omnicanal`
(commit `cb5ce65`), a pedido del usuario, para no empezar de cero. Por eso el código, los textos y
los identificadores todavía dicen "Kora": se renombran cuando esté definida la marca. Los dos repos
evolucionan por separado; no se sincronizan.

Esa base no corrió todavía la suite real (solo una simulada: 294/296). Lo primero es correrla:
`docker compose -f docker-compose.test.yml build && docker compose -f docker-compose.test.yml run --rm tests`.

## Prioridades (en este orden, acordado con el usuario)
1. **Atención por todos los canales de Casa Schettini**: varios números de WhatsApp, redes,
   Mercado Libre, email. La IA responde y deriva a una persona.
2. **Presupuestos y ventas**: seguimiento de cada oportunidad hasta cerrarla.
3. **Historial de cada cliente**: qué consultó, qué compró, qué se le cotizó.
4. **Avisos y promociones.**

Hecho del punto 1 (2026-12-09, rama `multicanal`, sin desplegar):
- **Varios números de WhatsApp**: `Channel.name`; `WhatsAppAdapter` guarda todo por `channelId`
  (sesión en `whatsapp-sessions/<channelId>`, la vieja por tenant se hereda); responder usa
  `sendFromChannel` con el canal de la conversación. Tope `WHATSAPP_MAX_PER_TENANT` (5).
  `PATCH /channels/:id` renombra; la bandeja muestra `channelName`.
- **Mercado Libre** (`channels/mercadolibre/`, `routes/mercadolibre.ts`): OAuth con la app de
  desarrollador de cada empresa; sin https se pega la URL de vuelta (redirect `https://www.google.com/`),
  con https vuelve a `/mercadolibre/vuelta`. Poll cada 60 s en worker-email. Contacto de pregunta =
  id del comprador (responder contesta todas sus preguntas pendientes); contacto de compra =
  `pack:<packId>:<buyerId>` (mensajes de 350 caracteres). `ML_API_URL` permite apuntar a una API
  simulada (así lo prueba `mercadolibre.integration.test.ts`). No se probó con una cuenta real.
- Guía para conectar las cuentas reales: `docs/CONECTAR_CANALES.md`.

Falta del punto 1: Instagram y Facebook (Messenger) y WhatsApp oficial, que necesitan la app de Meta
con webhook https (dominio) y, para usarse con clientes, la empresa verificada en Meta.

Hecho del punto 2 (2026-12-09, rama `multicanal`, sin desplegar): **presupuestos** (`Quote`,
`routes/quotes.ts`, `lib/quotes.ts`). Siempre cuelgan de una oportunidad (si se arman para un contacto,
se usa su oportunidad abierta o se crea una). Número correlativo por empresa; ítems en JSON con
centavos y cantidades con decimales; "vencido" no se guarda (enviado con `validUntil` pasado).
Enviado → oportunidad a "Propuesta" con el valor del presupuesto y tarea "Seguimiento del presupuesto
N.º X" a los 2 días hábiles; aceptado → oportunidad ganada y se cierra la tarea; un enviado no se
edita, se duplica. Link público `/presupuesto/:token` (API `/public/quotes/:token`) para imprimir y
aceptar; si acepta el cliente aparece en avisos. Panel: página `/presupuestos`, `QuoteEditor` (desde
la página, la ficha de la oportunidad y "Más → Armar presupuesto" en el chat, que lo manda por ese chat).

Hecho del punto 3 (2026-12-21, rama `multicanal`, sin desplegar): **historial del cliente**.
Una persona = un contacto principal más los que apuntan a él con `Contact.primaryContactId` (otro número,
Mercado Libre…); las conversaciones no se mueven, así cada una sigue respondiendo por su canal. Un
contacto nuevo de canal con el mismo teléfono/email que una sola persona conocida se agrupa solo
(`autoLinkNewContact` en `resolveChannelContact`); el resto se agrupa a mano (`POST /contacts/:id/link`,
`/unlink`, sugerencias en `/duplicates`). `GET /contacts/:id/history` (`lib/contact-history.ts`) arma
resumen (compras, presupuestos abiertos, cliente desde) y línea de tiempo; el listado oculta los
agrupados. La IA recibe un resumen corto de compras y presupuestos (`customerHistoryForAi`).
`Deal.value` y `Quote.total` pasaron a BigInt (centavos de pesos > $21 millones no entraban en Int):
las rutas los devuelven como número.

## Stack y reglas técnicas
- Backend: Node.js + TypeScript (Fastify 5, Prisma 6, Postgres 16, BullMQ + Redis). Frontend: React 19 +
  Vite. Cada canal es un adapter detrás de una interfaz común (`src/channels/types.ts`).
- IA: Claude en producción; proveedores gratis (`AI_PROVIDER=gemini|groq|openrouter`) solo con datos
  inventados. Nunca mandar datos reales de clientes a una IA gratis.
- Frontend: no usar `enum` (`erasableSyntaxOnly`); chequeo de tipos con
  `npx tsc -p tsconfig.app.json --noEmit` en `apps/frontend`. Textos en español con voseo, vocabulario
  en `docs/GLOSARIO.md`.
- Pruebas: `npm test` en `apps/backend` (descubre todos los `*.test.ts`, acepta filtros:
  `npm test -- whatsapp`); `npm run test:unit` no necesita base. Sin GitHub Actions pago: verificar
  con `docker-compose.test.yml`. No mergear a `main` sin esa verificación en verde.
- Despliegue: `scripts/desplegar.sh` (prueba, backup, cambia de versión). Todavía no hay servidor
  propio para CRM-CS: no usar el servidor de Kora.
- Credenciales de canal cifradas con `SECRETS_KEY` (`src/lib/secrets.ts`).
