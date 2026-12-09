import { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { isTokenVersion, isUuid } from '../lib/session-token';

const LOGIN_PATH = '/superadmin/auth/login';

export function registerSuperAdminAuth(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];
    if (path !== '/superadmin' && !path.startsWith('/superadmin/')) {
      return;
    }
    if (path === LOGIN_PATH) {
      return;
    }

    try {
      await request.jwtVerify();
    } catch {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    // Un token de tenant verifica la firma (mismo secreto) pero no trae superAdminId.
    const { superAdminId, tokenVersion } = request.user;
    if (!isUuid(superAdminId) || !isTokenVersion(tokenVersion)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    // Un Super Admin borrado o con la contraseña rotada no sigue entrando con un token viejo.
    const superAdmin = await prisma.superAdmin.findUnique({
      where: { id: superAdminId },
      select: { id: true, tokenVersion: true },
    });
    if (!superAdmin || superAdmin.tokenVersion !== tokenVersion) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    request.superAdminId = superAdmin.id;
  });
}
