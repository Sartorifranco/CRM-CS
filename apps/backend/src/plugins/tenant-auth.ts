import { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { isTokenVersion, isUuid } from '../lib/session-token';

const PUBLIC_PATHS = new Set([
  '/health',
  '/health/ready',
  '/auth/dev-token',
  '/auth/register',
  '/auth/login',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/billing/webhook',
]);

/**
 * Rutas públicas con un segmento variable, por ejemplo /unsubscribe/:token.
 * Todo /superadmin lo autentica el plugin de Super Admin, no este.
 */
const PUBLIC_PREFIXES = ['/unsubscribe/', '/widget/', '/superadmin', '/media/', '/public/'];

export function isPublicPath(path: string): boolean {
  if (PUBLIC_PATHS.has(path)) {
    return true;
  }
  return PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function registerTenantAuth(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];
    if (isPublicPath(path)) {
      return;
    }

    try {
      await request.jwtVerify();
    } catch {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    const { tenantId, userId, tokenVersion } = request.user;
    if (!isUuid(tenantId) || !isUuid(userId) || !isTokenVersion(tokenVersion)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    // La firma sola no alcanza: la persona tiene que seguir en ese tenant y el token tiene que
    // ser de su contraseña actual (sacarla del equipo borra la fila; cambiar o restablecer la
    // contraseña sube tokenVersion).
    const user = await prisma.user.findFirst({
      where: { id: userId, tenantId },
      select: { tenantId: true, tokenVersion: true, tenant: { select: { suspended: true } } },
    });
    if (!user || user.tokenVersion !== tokenVersion) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    request.tenantId = user.tenantId;

    if (user.tenant.suspended) {
      return reply.code(403).send({
        error: 'tenant_suspended',
        message: 'Esta cuenta está suspendida. Contactá a soporte.',
      });
    }
  });
}
