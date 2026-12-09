import { Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';

const BCRYPT_ROUNDS = 10;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
let dummyPasswordHash: string | undefined;

interface LoginBody {
  email: string;
  password: string;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function passwordMatches(
  password: string,
  passwordHash: string | undefined,
): Promise<boolean> {
  dummyPasswordHash ??= await bcrypt.hash('not-a-superadmin-password', BCRYPT_ROUNDS);
  const matches = await bcrypt.compare(password, passwordHash ?? dummyPasswordHash);
  return passwordHash !== undefined && matches;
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

export async function registerSuperAdminAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: LoginBody }>(
    '/superadmin/auth/login',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['email', 'password'],
          additionalProperties: false,
          properties: {
            email: { type: 'string', minLength: 3 },
            password: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const email = normalizeEmail(request.body.email);
      const { password } = request.body;

      if (!EMAIL_PATTERN.test(email)) {
        return reply.code(401).send({ error: 'invalid_credentials' });
      }

      try {
        const superAdmin = await prisma.superAdmin.findUnique({
          where: { email },
          select: { id: true, passwordHash: true, tokenVersion: true },
        });

        const matches = await passwordMatches(password, superAdmin?.passwordHash);
        if (!superAdmin || !matches) {
          return reply.code(401).send({ error: 'invalid_credentials' });
        }

        // El tipo compartido del JWT describe el token de un tenant.
        // Este payload lleva solo superAdminId y tokenVersion: el cast no agrega tenantId ni userId.
        const token = await reply.jwtSign({
          superAdminId: superAdmin.id,
          tokenVersion: superAdmin.tokenVersion,
        } as { tenantId: string; userId: string; superAdminId: string; tokenVersion: number });
        return { token };
      } catch (error) {
        if (isDatabaseUnavailable(error)) {
          return reply.code(503).send({ error: 'database_unavailable' });
        }
        throw error;
      }
    },
  );
}
