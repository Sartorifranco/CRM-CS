# CRM-CS

CRM omnicanal: centraliza las consultas de todos los canales (varios números de WhatsApp, redes,
Mercado Libre, email, chat web), responde con IA y deriva a una persona cuando hace falta.
Primer cliente: Casa Schettini. Después, a la venta para otros comercios y empresas.

- `apps/backend`: API Node.js (Fastify, Prisma, Postgres, BullMQ/Redis) y workers de canales.
- `apps/frontend`: panel en React.
- `apps/storefront`: tienda pública (heredada de la base; no es prioridad).

Probar y desplegar: `docs/PROBAR_Y_DESPLEGAR.md`.
