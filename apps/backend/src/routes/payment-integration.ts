import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { decryptSecret, encryptSecret } from '../lib/secrets';
import { prisma } from '../db/prisma';
import { isTenantAdmin } from '../lib/tenant-admin';

interface PutBody {
  accessToken: string;
}

function sendDataError(error: unknown, reply: FastifyReply): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2003') {
      void reply.code(404).send({ error: 'tenant_not_found' });
      return true;
    }
    if (
      error.code === 'P1000' ||
      error.code === 'P1001' ||
      error.code === 'P1003' ||
      error.code === 'P1017' ||
      error.code === 'P2021'
    ) {
      void reply.code(503).send({ error: 'database_unavailable' });
      return true;
    }
  }
  return false;
}

/** Nunca devuelve el token completo: solo si hay uno y sus últimos 4 caracteres. */
function publicView(row: { provider: string; accessToken: string } | null) {
  if (!row) {
    return { configured: false, provider: 'mercadopago', last4: null };
  }
  return { configured: true, provider: row.provider, last4: decryptSecret(row.accessToken).slice(-4) };
}

export async function registerPaymentIntegrationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/payment-integration', async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    try {
      const row = await prisma.paymentIntegration.findUnique({
        where: { tenantId },
        select: { provider: true, accessToken: true },
      });
      return publicView(row);
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });

  app.put<{ Body: PutBody }>(
    '/payment-integration',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['accessToken'],
          properties: {
            accessToken: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId || !request.user?.userId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      const accessToken = request.body.accessToken.trim();
      if (!accessToken) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      try {
        if (!(await isTenantAdmin(request.user.userId, tenantId))) {
          return reply.code(403).send({ error: 'forbidden' });
        }
        const row = await prisma.paymentIntegration.upsert({
          where: { tenantId },
          create: { tenantId, accessToken: encryptSecret(accessToken) },
          update: { accessToken: encryptSecret(accessToken) },
          select: { provider: true, accessToken: true },
        });
        return publicView(row);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );
}
