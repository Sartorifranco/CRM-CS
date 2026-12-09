import { Prisma } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { isTenantAdmin } from '../lib/tenant-admin';
import { requireProduct } from '../platform/products';

interface OnboardingUpdateBody {
  step?: 1 | 2 | 3;
  status?: 'pending' | 'completed';
}

interface OnboardingResponse {
  status: string;
  step: number;
  completedAt: Date | null;
  canEdit: boolean;
  checks: {
    businessInfo: boolean;
    channelConnected: boolean;
  };
}

const updateBodySchema = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    step: { type: 'integer', enum: [1, 2, 3] },
    status: { type: 'string', enum: ['pending', 'completed'] },
  },
} as const;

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
    if (error.code === 'P2023') {
      void reply.code(400).send({ error: 'invalid_id' });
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

function hasBusinessInfo(businessInfo: unknown): boolean {
  if (!businessInfo || typeof businessInfo !== 'object' || Array.isArray(businessInfo)) {
    return false;
  }
  const info = businessInfo as Record<string, unknown>;
  const rubro = typeof info.rubro === 'string' ? info.rubro.trim() : '';
  const descripcion = typeof info.descripcion === 'string' ? info.descripcion.trim() : '';
  return rubro.length > 0 || descripcion.length > 0;
}

async function buildOnboardingResponse(
  tenantId: string,
  userId: string,
): Promise<OnboardingResponse> {
  const [tenant, channelConnected, canEdit] = await Promise.all([
    prisma.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: {
        onboardingStatus: true,
        onboardingStep: true,
        onboardingCompletedAt: true,
        businessInfo: true,
      },
    }),
    prisma.channel
      .count({ where: { tenantId, status: 'connected' } })
      .then((count) => count > 0),
    isTenantAdmin(userId, tenantId),
  ]);

  return {
    status: tenant.onboardingStatus,
    step: tenant.onboardingStep,
    completedAt: tenant.onboardingCompletedAt,
    canEdit,
    checks: {
      businessInfo: hasBusinessInfo(tenant.businessInfo),
      channelConnected,
    },
  };
}

export async function registerOnboardingRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

    app.get('/onboarding', async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId || !request.user?.userId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        return await buildOnboardingResponse(tenantId, request.user.userId);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    });

    app.put<{ Body: OnboardingUpdateBody }>(
      '/onboarding',
      { schema: { body: updateBodySchema } },
      async (request, reply) => {
        const tenantId = request.tenantId;
        if (!tenantId || !request.user?.userId) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        try {
          if (!(await isTenantAdmin(request.user.userId, tenantId))) {
            return reply.code(403).send({ error: 'forbidden' });
          }

          const { step, status } = request.body;
          const data: Prisma.TenantUpdateInput = {};
          if (step !== undefined) {
            data.onboardingStep = step;
          }
          if (status === 'completed') {
            data.onboardingStatus = 'completed';
            data.onboardingCompletedAt = new Date();
          } else if (status === 'pending') {
            data.onboardingStatus = 'pending';
            data.onboardingCompletedAt = null;
          }

          await prisma.tenant.update({
            where: { id: tenantId },
            data,
          });

          if (status === 'completed') {
            await recordAudit({
              tenantId,
              actorUserId: request.user.userId,
              action: 'onboarding.completed',
              entityType: 'tenant',
              entityId: tenantId,
            });
          }

          return await buildOnboardingResponse(tenantId, request.user.userId);
        } catch (error) {
          if (sendDataError(error, reply)) {
            return;
          }
          throw error;
        }
      },
    );
  });
}
