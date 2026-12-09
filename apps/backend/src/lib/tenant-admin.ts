import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../db/prisma';

/** Mismo criterio que `POST /billing/checkout-session`: solo el rol `admin` del tenant. */
export async function isTenantAdmin(userId: string, tenantId: string): Promise<boolean> {
  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId },
    select: { role: true },
  });
  return user?.role === 'admin';
}

/** preHandler: la ruta es solo para administradores de la empresa. */
export async function requireTenantAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const tenantId = request.tenantId;
  if (!tenantId || !(await isTenantAdmin(request.user.userId, tenantId))) {
    await reply.code(403).send({
      error: 'forbidden',
      message: 'Solo un administrador puede hacer esto.',
    });
  }
}
