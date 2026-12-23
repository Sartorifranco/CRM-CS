import Fastify, { FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import fastifyRateLimit from '@fastify/rate-limit';
import { registerTenantAuth } from './plugins/tenant-auth';
import { registerSuperAdminAuth } from './plugins/superadmin-auth';
import { registerHealthRoutes } from './routes/health';
import { registerAuthRoutes } from './routes/auth';
import { registerSuperAdminAuthRoutes } from './routes/superadmin-auth';
import { registerSuperAdminRoutes } from './routes/superadmin';
import { registerWhatsAppRoutes } from './routes/whatsapp';
import { registerEmailRoutes } from './routes/email';
import { registerWebChatRoutes } from './routes/webchat';
import { registerTelegramRoutes } from './routes/telegram';
import { registerMercadoLibreRoutes } from './routes/mercadolibre';
import { registerQuoteRoutes } from './routes/quotes';
import { registerContactLinkRoutes } from './routes/contact-links';
import { registerWidgetRoutes } from './routes/widget';
import { registerChannelsRoutes } from './routes/channels';
import { registerConversationRoutes } from './routes/conversations';
import {
  registerAgentProfileRoutes,
  type AgentProfileRouteOptions,
} from './routes/agent-profiles';
import { registerOnboardingRoutes } from './routes/onboarding';
import { registerTeamRoutes } from './routes/team';
import { registerBillingRoutes } from './routes/billing';
import { registerCampaignRoutes } from './routes/campaigns';
import { registerContactRoutes } from './routes/contacts';
import { registerDealRoutes } from './routes/deals';
import { registerTagRoutes } from './routes/tags';
import { registerTaskRoutes } from './routes/tasks';
import { registerAuditLogRoutes } from './routes/audit-log';
import { registerAppointmentRoutes } from './routes/appointments';
import { registerNotificationRoutes } from './routes/notifications';
import { registerCustomActionRoutes } from './routes/custom-actions';
import { registerPaymentIntegrationRoutes } from './routes/payment-integration';
import { registerMetricsRoutes } from './routes/metrics';
import { registerPlatformRoutes } from './routes/platform';
import { registerProductRoutes } from './platform/routes/products';
import { registerEcommerceRoutes } from './products/ecommerce/routes';
import { registerPublicStorefrontRoutes } from './products/ecommerce/storefront';
import { setOrderPaymentFetch } from './products/ecommerce/order-payment';
import type { FetchLike } from './lib/mercadopago';
import { setBillingMpFetch } from './platform/billing-sync';
import { SESSION_TOKEN_TTL } from './lib/session-token';

export interface AppOptions {
  jwtSecret: string;
  logger?: boolean;
  /**
   * Modelo de la simulación de perfiles. Si no se pasa, esa ruta usa la API de Claude.
   * Los tests lo reemplazan para no llamar a la API.
   */
  aiComplete?: AgentProfileRouteOptions['complete'];
  /** `fetch` de Mercado Pago (tienda / preferencias / suscripciones). Inyectable en tests. */
  mercadoPagoFetch?: FetchLike;
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    // Solo nginx llega al backend (el puerto no está publicado) y vive en la red interna de
    // Docker. Confiar únicamente en direcciones internas hace que request.ip sea la IP real del
    // cliente (la que nginx agrega al final de X-Forwarded-For): sin esto todos los usuarios se
    // veían como la IP de nginx y compartían el mismo límite de pedidos. Una IP falsa que mande
    // el cliente queda antes que la real en el header y se ignora.
    trustProxy: ['loopback', 'uniquelocal'],
    logger:
      options.logger ?? {
        redact: ['req.headers.authorization', 'req.headers.cookie'],
      },
  });

  // El JWT se registra antes del límite de pedidos para poder contar por usuario.
  // Un token sin exp/iat (o más viejo que SESSION_TOKEN_TTL) no verifica.
  await app.register(fastifyJwt, {
    secret: options.jwtSecret,
    sign: { expiresIn: SESSION_TOKEN_TTL },
    verify: { requiredClaims: ['exp', 'iat'], maxAge: SESSION_TOKEN_TTL },
  });

  // Usuarios logueados: límite por usuario (varios agentes detrás de la misma IP de una oficina no
  // se bloquean entre sí). Sin sesión: límite por IP. Las rutas de /auth tienen límites propios
  // más estrictos, también por IP.
  await app.register(fastifyRateLimit, {
    timeWindow: '1 minute',
    keyGenerator: async (request) => {
      try {
        const payload = (await request.jwtVerify()) as { userId?: string; superAdminId?: string };
        const id = payload.userId ?? payload.superAdminId;
        if (id) {
          return `user:${id}`;
        }
      } catch {
        // sin token válido: se cuenta por IP
      }
      return `ip:${request.ip}`;
    },
    max: (_request, key) => (key.startsWith('user:') ? 600 : 100),
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      error: 'rate_limited',
      message: `Demasiados pedidos seguidos. Probá de nuevo en ${Math.max(1, Math.ceil(context.ttl / 1000))} s.`,
    }),
  });
  setOrderPaymentFetch(options.mercadoPagoFetch ?? null);
  setBillingMpFetch(options.mercadoPagoFetch ?? null);

  registerTenantAuth(app);
  registerSuperAdminAuth(app);
  await registerHealthRoutes(app);
  await registerAuthRoutes(app);
  await registerSuperAdminAuthRoutes(app);
  await registerSuperAdminRoutes(app);
  await registerWhatsAppRoutes(app);
  await registerEmailRoutes(app);
  await registerWebChatRoutes(app);
  await registerTelegramRoutes(app);
  await registerMercadoLibreRoutes(app);
  await registerQuoteRoutes(app);
  await registerContactLinkRoutes(app);
  await registerWidgetRoutes(app);
  await registerChannelsRoutes(app);
  await registerConversationRoutes(app);
  await registerAgentProfileRoutes(app, { complete: options.aiComplete });
  await registerOnboardingRoutes(app);
  await registerTeamRoutes(app);
  await registerBillingRoutes(app, { mercadoPagoFetch: options.mercadoPagoFetch });
  await registerCampaignRoutes(app);
  await registerContactRoutes(app);
  await registerDealRoutes(app);
  await registerTagRoutes(app);
  await registerTaskRoutes(app);
  await registerAuditLogRoutes(app);
  await registerAppointmentRoutes(app);
  await registerNotificationRoutes(app);
  await registerCustomActionRoutes(app);
  await registerPaymentIntegrationRoutes(app);
  await registerMetricsRoutes(app);
  await registerPlatformRoutes(app);
  await registerProductRoutes(app);
  await registerEcommerceRoutes(app);
  await registerPublicStorefrontRoutes(app, {
    mercadoPagoFetch: options.mercadoPagoFetch,
  });

  return app;
}
