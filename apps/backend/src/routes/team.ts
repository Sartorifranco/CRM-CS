import { randomBytes } from 'crypto';
import { Prisma, type UserRole } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { agentLimitForTenant } from '../platform/usage';
import { publicAppUrl, sendSystemMail } from '../lib/system-mailer';

const BCRYPT_ROUNDS = 10;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const USER_ROLES = ['admin', 'agent'] as const;

interface InviteBody {
  email: string;
  name: string;
  role: UserRole;
}

interface TeamUserParams {
  id: string;
}

const teamUserSelect = {
  id: true,
  name: true,
  email: true,
  role: true,
} satisfies Prisma.UserSelect;

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function isUserRole(value: string): value is UserRole {
  return (USER_ROLES as readonly string[]).includes(value);
}

function isDatabaseUnavailable(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return (
      error.code === 'P1000' ||
      error.code === 'P1001' ||
      error.code === 'P1003' ||
      error.code === 'P1017' ||
      error.code === 'P2021'
    );
  }
  return false;
}

function sendDatabaseError(error: unknown, reply: FastifyReply): boolean {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    void reply.code(409).send({ error: 'email_already_registered' });
    return true;
  }
  if (isDatabaseUnavailable(error)) {
    void reply.code(503).send({ error: 'database_unavailable' });
    return true;
  }
  return false;
}

function requireTenant(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const tenantId = request.tenantId;
  if (!tenantId || !request.user?.userId) {
    void reply.code(401).send({ error: 'unauthorized' });
    return undefined;
  }
  return tenantId;
}

export async function registerTeamRoutes(app: FastifyInstance): Promise<void> {
  app.get('/team', async (request, reply) => {
    const tenantId = requireTenant(request, reply);
    if (!tenantId) {
      return;
    }

    try {
      return await prisma.user.findMany({
        where: { tenantId },
        orderBy: [{ name: 'asc' }, { email: 'asc' }],
        select: teamUserSelect,
      });
    } catch (error) {
      if (sendDatabaseError(error, reply)) {
        return;
      }
      throw error;
    }
  });

  app.post<{ Body: InviteBody }>(
    '/team/invite',
    {
      schema: {
        body: {
          type: 'object',
          required: ['email', 'name', 'role'],
          additionalProperties: false,
          properties: {
            email: { type: 'string', minLength: 3 },
            name: { type: 'string', minLength: 1 },
            role: { type: 'string', enum: [...USER_ROLES] },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenant(request, reply);
      if (!tenantId) {
        return;
      }

      const userId = request.user.userId;
      const name = request.body.name.trim();
      const email = normalizeEmail(request.body.email);
      const { role } = request.body;

      if (!name || !EMAIL_PATTERN.test(email) || !isUserRole(role)) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      try {
        const caller = await prisma.user.findFirst({
          where: { id: userId, tenantId },
          select: { role: true },
        });
        if (!caller || caller.role !== 'admin') {
          return reply.code(403).send({ error: 'forbidden' });
        }

        const existing = await prisma.user.findUnique({
          where: { email },
          select: { id: true },
        });
        if (existing) {
          return reply.code(409).send({ error: 'email_already_registered' });
        }

        const tenant = await prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { id: true },
        });
        if (!tenant) {
          return reply.code(401).send({ error: 'unauthorized' });
        }

        const agentCount = await prisma.user.count({
          where: { tenantId, role: { in: ['admin', 'agent'] } },
        });
        const agentLimit = await agentLimitForTenant(tenantId);
        if (agentCount >= agentLimit) {
          return reply.code(409).send({
            error: 'plan_limit_reached',
            message: `Tu plan permite hasta ${agentLimit} personas en el equipo. Cambiá de plan para invitar a más.`,
          });
        }

        const temporaryPassword = randomBytes(18).toString('base64url');
        const passwordHash = await bcrypt.hash(temporaryPassword, BCRYPT_ROUNDS);
        const created = await prisma.user.create({
          data: {
            tenantId,
            email,
            name,
            role,
            passwordHash,
          },
          select: { id: true, email: true, role: true },
        });

        const link = `${publicAppUrl()}/login`;
        try {
          await sendSystemMail({
            to: email,
            subject: 'Invitación al equipo',
            text: [
              `Hola ${name},`,
              'Te invitaron a sumarte al equipo.',
              '',
              `Email: ${email}`,
              `Contraseña temporal: ${temporaryPassword}`,
              '',
              `Ingresá en ${link} y cambiá la contraseña.`,
            ].join('\n'),
            link,
          });
        } catch (error) {
          request.log.error(
            { err: error, userId: created.id },
            'El agente quedó creado, pero no se pudo enviar el mail de invitación',
          );
        }

        await recordAudit({
          tenantId,
          actorUserId: userId,
          action: 'team.invited',
          entityType: 'user',
          entityId: created.id,
          metadata: { email: created.email, role: created.role },
        });

        return reply.code(201).send(created);
      } catch (error) {
        if (sendDatabaseError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: TeamUserParams }>(
    '/team/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenant(request, reply);
      if (!tenantId) {
        return;
      }

      const callerId = request.user.userId;
      const { id } = request.params;

      try {
        const caller = await prisma.user.findFirst({
          where: { id: callerId, tenantId },
          select: { role: true },
        });
        if (!caller || caller.role !== 'admin') {
          return reply.code(403).send({ error: 'forbidden' });
        }

        const target = await prisma.user.findFirst({
          where: { id, tenantId },
          select: { id: true, role: true, email: true },
        });
        if (!target) {
          return reply.code(404).send({ error: 'user_not_found' });
        }

        if (target.id.toLowerCase() === callerId.toLowerCase()) {
          return reply.code(400).send({ error: 'cannot_remove_self' });
        }

        if (target.role === 'admin') {
          const adminCount = await prisma.user.count({
            where: { tenantId, role: 'admin' },
          });
          if (adminCount <= 1) {
            return reply.code(400).send({ error: 'cannot_remove_last_admin' });
          }
        }

        await prisma.user.delete({ where: { id: target.id } });
        await recordAudit({
          tenantId,
          actorUserId: callerId,
          action: 'team.removed',
          entityType: 'user',
          entityId: target.id,
          metadata: { email: target.email },
        });
        return reply.code(200).send({ ok: true });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2025'
        ) {
          return reply.code(404).send({ error: 'user_not_found' });
        }
        if (sendDatabaseError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );
}
