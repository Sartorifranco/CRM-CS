import { createHash, randomBytes } from 'crypto';
import { Prisma, type Product } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { trialEndsAtFrom } from '../platform/plans';
import { publicAppUrl, sendSystemMail } from '../lib/system-mailer';
import { isProductId, productCatalogEntry } from '../platform/products';
import { isUuid } from '../lib/session-token';

const BCRYPT_ROUNDS = 10;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
const FORGOT_PASSWORD_RESPONSE = { ok: true };
let dummyPasswordHash: string | undefined;

interface RegisterBody {
  companyName: string;
  name: string;
  email: string;
  password: string;
  acceptedTerms: boolean;
  product?: Product;
}

interface LoginBody {
  email: string;
  password: string;
}

interface DevTokenBody {
  tenantId: string;
  userId: string;
}

interface ForgotPasswordBody {
  email: string;
}

interface ResetPasswordBody {
  token: string;
  newPassword: string;
}

interface ChangePasswordBody {
  currentPassword: string;
  newPassword: string;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function passwordMatches(
  password: string,
  passwordHash: string | undefined,
): Promise<boolean> {
  dummyPasswordHash ??= await bcrypt.hash('not-a-user-password', BCRYPT_ROUNDS);
  const matches = await bcrypt.compare(password, passwordHash ?? dummyPasswordHash);
  return passwordHash !== undefined && matches;
}

function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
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

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: RegisterBody }>(
    '/auth/register',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['companyName', 'name', 'email', 'password', 'acceptedTerms'],
          additionalProperties: false,
          properties: {
            companyName: { type: 'string', minLength: 1 },
            name: { type: 'string', minLength: 1 },
            email: { type: 'string', minLength: 3 },
            password: { type: 'string', minLength: 8 },
            acceptedTerms: { type: 'boolean' },
            product: { type: 'string', enum: ['crm', 'ecommerce', 'tickets'] },
          },
        },
      },
    },
    async (request, reply) => {
      const companyName = request.body.companyName.trim();
      const name = request.body.name.trim();
      const email = normalizeEmail(request.body.email);
      const { password, acceptedTerms } = request.body;
      const productRaw = request.body.product ?? 'crm';

      if (!companyName || !name || !EMAIL_PATTERN.test(email)) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      if (acceptedTerms !== true) {
        return reply.code(400).send({ error: 'terms_not_accepted' });
      }

      if (!isProductId(productRaw)) {
        return reply.code(400).send({ error: 'invalid_body' });
      }
      const productEntry = productCatalogEntry(productRaw);
      if (!productEntry?.available) {
        return reply.code(400).send({ error: 'product_not_available' });
      }

      try {
        const existing = await prisma.user.findUnique({
          where: { email },
          select: { id: true },
        });
        if (existing) {
          return reply.code(409).send({ error: 'email_already_registered' });
        }

        const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
        const trialEndsAt = trialEndsAtFrom();
        const user = await prisma.$transaction(async (tx) => {
          const tenant = await tx.tenant.create({
            data: {
              name: companyName,
              plan: 'trial',
              trialEndsAt,
            },
          });
          await tx.tenantProduct.create({
            data: {
              tenantId: tenant.id,
              product: productRaw,
              status: 'trialing',
              trialEndsAt,
            },
          });
          await tx.agentProfile.create({
            data: {
              tenantId: tenant.id,
              name: 'Asistente de atención',
              role: 'customer_service',
              isDefault: true,
              systemPrompt: '',
              knowledgeBase: {},
              escalationRules: {},
              assistantSettings: {
                tono: 'cercano',
                trato: 'vos',
                derivarCuando: ['reclamo', 'pide_persona', 'no_sabe'],
              },
            },
          });
          return tx.user.create({
            data: {
              tenantId: tenant.id,
              email,
              passwordHash,
              role: 'admin',
              name,
              termsAcceptedAt: new Date(),
            },
            select: { id: true, tenantId: true, tokenVersion: true },
          });
        });

        const token = await reply.jwtSign({
          tenantId: user.tenantId,
          userId: user.id,
          tokenVersion: user.tokenVersion,
        });
        return reply.code(201).send({ token });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          return reply.code(409).send({ error: 'email_already_registered' });
        }
        if (isDatabaseUnavailable(error)) {
          return reply.code(503).send({ error: 'database_unavailable' });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: LoginBody }>(
    '/auth/login',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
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
        const user = await prisma.user.findUnique({
          where: { email },
          select: { id: true, tenantId: true, passwordHash: true, tokenVersion: true },
        });

        const matches = await passwordMatches(password, user?.passwordHash);
        if (!user || !matches) {
          return reply.code(401).send({ error: 'invalid_credentials' });
        }

        const token = await reply.jwtSign({
          tenantId: user.tenantId,
          userId: user.id,
          tokenVersion: user.tokenVersion,
        });
        return { token };
      } catch (error) {
        if (isDatabaseUnavailable(error)) {
          return reply.code(503).send({ error: 'database_unavailable' });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: ForgotPasswordBody }>(
    '/auth/forgot-password',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['email'],
          additionalProperties: false,
          properties: {
            email: { type: 'string', minLength: 3 },
          },
        },
      },
    },
    async (request, reply) => {
      const email = normalizeEmail(request.body.email);
      if (!EMAIL_PATTERN.test(email)) {
        return reply.code(200).send(FORGOT_PASSWORD_RESPONSE);
      }

      try {
        const user = await prisma.user.findUnique({
          where: { email },
          select: { id: true },
        });
        if (!user) {
          return reply.code(200).send(FORGOT_PASSWORD_RESPONSE);
        }

        const token = randomBytes(32).toString('hex');
        const passwordResetExpiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);
        await prisma.user.update({
          where: { id: user.id },
          data: {
            passwordResetTokenHash: hashResetToken(token),
            passwordResetExpiresAt,
          },
        });

        const link = `${publicAppUrl()}/reset-password?token=${token}`;
        try {
          await sendSystemMail({
            to: email,
            subject: 'Restablecer contraseña',
            text: [
              'Recibimos un pedido para restablecer tu contraseña.',
              'El enlace vence en 1 hora:',
              link,
              '',
              'Si no pediste este cambio, ignorá este mensaje.',
            ].join('\n'),
            link,
          });
        } catch (error) {
          console.error(
            'No se pudo enviar el mail de restablecimiento:',
            error instanceof Error ? error.message : error,
          );
        }

        return reply.code(200).send(FORGOT_PASSWORD_RESPONSE);
      } catch (error) {
        if (isDatabaseUnavailable(error)) {
          return reply.code(503).send({ error: 'database_unavailable' });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: ResetPasswordBody }>(
    '/auth/reset-password',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['token', 'newPassword'],
          additionalProperties: false,
          properties: {
            token: { type: 'string', minLength: 1 },
            newPassword: { type: 'string', minLength: 8 },
          },
        },
      },
    },
    async (request, reply) => {
      const { token, newPassword } = request.body;
      const tokenHash = hashResetToken(token);

      try {
        const user = await prisma.user.findUnique({
          where: { passwordResetTokenHash: tokenHash },
          select: { id: true, passwordResetExpiresAt: true },
        });
        if (
          !user?.passwordResetExpiresAt ||
          user.passwordResetExpiresAt.getTime() <= Date.now()
        ) {
          return reply.code(400).send({ error: 'invalid_or_expired_token' });
        }

        const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
        await prisma.user.update({
          where: { id: user.id },
          data: {
            passwordHash,
            passwordResetTokenHash: null,
            passwordResetExpiresAt: null,
            tokenVersion: { increment: 1 },
          },
        });

        return { ok: true };
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2025'
        ) {
          return reply.code(400).send({ error: 'invalid_or_expired_token' });
        }
        if (isDatabaseUnavailable(error)) {
          return reply.code(503).send({ error: 'database_unavailable' });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: ChangePasswordBody }>(
    '/auth/change-password',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['currentPassword', 'newPassword'],
          additionalProperties: false,
          properties: {
            currentPassword: { type: 'string', minLength: 1 },
            newPassword: { type: 'string', minLength: 8 },
          },
        },
      },
    },
    async (request, reply) => {
      const userId = request.user?.userId;
      const tenantId = request.tenantId;
      if (!userId || !tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const { currentPassword, newPassword } = request.body;

      try {
        const user = await prisma.user.findFirst({
          where: { id: userId, tenantId },
          select: { id: true, passwordHash: true },
        });

        const matches = await passwordMatches(currentPassword, user?.passwordHash);
        if (!user || !matches) {
          return reply.code(401).send({ error: 'invalid_current_password' });
        }

        // Sube tokenVersion: todas las sesiones abiertas (esta incluida) dejan de valer.
        // Esta sesión sigue con el token nuevo que se devuelve.
        const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
        const updated = await prisma.user.update({
          where: { id: user.id, tokenVersion: request.user.tokenVersion },
          data: { passwordHash, tokenVersion: { increment: 1 } },
          select: { id: true, tenantId: true, tokenVersion: true },
        });

        const token = await reply.jwtSign({
          tenantId: updated.tenantId,
          userId: updated.id,
          tokenVersion: updated.tokenVersion,
        });
        return reply.code(200).send({ ok: true, token });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2025'
        ) {
          return reply.code(401).send({ error: 'unauthorized' });
        }
        if (isDatabaseUnavailable(error)) {
          return reply.code(503).send({ error: 'database_unavailable' });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: DevTokenBody }>(
    '/auth/dev-token',
    {
      schema: {
        body: {
          type: 'object',
          required: ['tenantId', 'userId'],
          additionalProperties: false,
          properties: {
            tenantId: { type: 'string', minLength: 1 },
            userId: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      // Atajo de desarrollo: firma un JWT sin comprobar usuario ni contraseña.
      // En producción no debe existir, por eso responde como si la ruta no estuviera.
      if (process.env.NODE_ENV === 'production') {
        return reply.callNotFound();
      }

      const { tenantId, userId } = request.body;
      if (!isUuid(tenantId) || !isUuid(userId)) {
        return reply.code(404).send({ error: 'user_not_found' });
      }
      const user = await prisma.user.findFirst({
        where: { id: userId, tenantId },
        select: { id: true, tenantId: true, tokenVersion: true },
      });
      if (!user) {
        return reply.code(404).send({ error: 'user_not_found' });
      }

      const token = await reply.jwtSign({
        tenantId: user.tenantId,
        userId: user.id,
        tokenVersion: user.tokenVersion,
      });
      return { token };
    },
  );
}
