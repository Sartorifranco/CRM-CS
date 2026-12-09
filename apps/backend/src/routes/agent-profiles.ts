import { Prisma, type AgentAutonomyLevel, type AgentProfile, type AgentRole } from '@prisma/client';
import { FastifyInstance, FastifyReply } from 'fastify';
import { executeActionSimulated } from '../ai/actions';
import {
  AIEngineService,
  type GenerateReplyOptions,
  type ReplyContext,
} from '../ai/AIEngineService';
import { prisma } from '../db/prisma';
import { recordAudit } from '../lib/audit-log';
import { isTenantAdmin } from '../lib/tenant-admin';
import { requireProduct } from '../platform/products';


const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const AGENT_ROLES = ['customer_service', 'post_sale', 'sales_prospecting', 'custom'] as const;

const AUTONOMY_LEVELS = ['auto_resolve', 'requires_approval', 'always_escalate'] as const;

const BUILT_IN_ACTIONS = ['schedule_appointment', 'create_payment_link'] as const;

const DERIVAR_CUANDO = [
  'reclamo',
  'pide_persona',
  'no_sabe',
  'pagos_facturas',
  'datos_sensibles',
] as const;

const ACTIONS_REQUIRE_AUTO_RESOLVE = {
  error: 'actions_require_auto_resolve',
  message: 'Las acciones de IA solo se pueden activar en perfiles con autonomía auto_resolve.',
} as const;

interface AssistantSettingsBody {
  nombreAsistente?: string;
  tono?: 'cercano' | 'formal';
  trato?: 'vos' | 'tu' | 'usted';
  derivarCuando?: Array<(typeof DERIVAR_CUANDO)[number]>;
  derivarOtros?: string;
}

interface BusinessInfoBody {
  rubro?: string;
  descripcion?: string;
  zona?: string;
  horarios?: string;
  mediosDePago?: string;
  envios?: string;
  web?: string;
  otros?: string;
}

interface AgentProfileBody {
  name: string;
  role: AgentRole;
  systemPrompt?: string;
  knowledgeBase: Record<string, unknown>;
  escalationRules: Record<string, unknown>;
  autonomyLevel?: AgentAutonomyLevel;
  actionsEnabled?: boolean;
  enabledBuiltInActions?: string[];
  assistantSettings?: AssistantSettingsBody;
}

interface AgentProfileUpdateBody extends AgentProfileBody {
  isDefault: boolean;
}

interface AgentProfileParams {
  id: string;
}

interface SimulateBody {
  messages: Array<{ sender: 'contact' | 'bot'; content: string }>;
}

export interface AgentProfileRouteOptions {
  /** Modelo inyectado en tests. En producción se usa la API de Claude. */
  complete?: GenerateReplyOptions['complete'];
}

const agentProfileSelect = {
  id: true,
  name: true,
  role: true,
  systemPrompt: true,
  knowledgeBase: true,
  escalationRules: true,
  assistantSettings: true,
  autonomyLevel: true,
  actionsEnabled: true,
  enabledBuiltInActions: true,
  isDefault: true,
  createdAt: true,
} satisfies Prisma.AgentProfileSelect;

const assistantSettingsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    nombreAsistente: { type: 'string', maxLength: 60 },
    tono: { type: 'string', enum: ['cercano', 'formal'] },
    trato: { type: 'string', enum: ['vos', 'tu', 'usted'] },
    derivarCuando: {
      type: 'array',
      uniqueItems: true,
      items: { type: 'string', enum: [...DERIVAR_CUANDO] },
    },
    derivarOtros: { type: 'string', maxLength: 500 },
  },
} as const;

const businessInfoSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    rubro: { type: 'string', maxLength: 2000 },
    descripcion: { type: 'string', maxLength: 2000 },
    zona: { type: 'string', maxLength: 2000 },
    horarios: { type: 'string', maxLength: 2000 },
    mediosDePago: { type: 'string', maxLength: 2000 },
    envios: { type: 'string', maxLength: 2000 },
    web: { type: 'string', maxLength: 2000 },
    otros: { type: 'string', maxLength: 2000 },
  },
} as const;

const profileFieldsSchema = {
  name: { type: 'string', minLength: 1, maxLength: 120 },
  role: { type: 'string', enum: [...AGENT_ROLES] },
  systemPrompt: { type: 'string' },
  knowledgeBase: { type: 'object' },
  escalationRules: { type: 'object' },
  autonomyLevel: { type: 'string', enum: [...AUTONOMY_LEVELS] },
  actionsEnabled: { type: 'boolean' },
  enabledBuiltInActions: {
    type: 'array',
    uniqueItems: true,
    items: { type: 'string', enum: [...BUILT_IN_ACTIONS] },
  },
  assistantSettings: assistantSettingsSchema,
} as const;

const createBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'role', 'knowledgeBase', 'escalationRules'],
  properties: profileFieldsSchema,
} as const;

const updateBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'role', 'knowledgeBase', 'escalationRules', 'isDefault'],
  properties: {
    ...profileFieldsSchema,
    isDefault: { type: 'boolean' },
  },
} as const;

const businessInfoBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['businessInfo'],
  properties: {
    businessInfo: businessInfoSchema,
  },
} as const;

const idParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

const simulateBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['messages'],
  properties: {
    messages: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['sender', 'content'],
        properties: {
          sender: { type: 'string', enum: ['contact', 'bot'] },
          content: { type: 'string' },
        },
      },
    },
  },
} as const;

/**
 * Mismo armado que `loadDefaultContext` en AIEngineService: las herramientas solo
 * existen si el perfil es `auto_resolve` y tiene las acciones prendidas. Los mensajes
 * y el contacto salen de lo que mandó el admin, no de una conversación real.
 */
async function buildSimulationContext(
  tenantId: string,
  agentProfile: AgentProfile,
  messages: SimulateBody['messages'],
): Promise<ReplyContext> {
  const actionsActive = agentProfile.autonomyLevel === 'auto_resolve' && agentProfile.actionsEnabled;
  const [customActions, tenant] = await Promise.all([
    actionsActive
      ? prisma.customAction.findMany({
          where: { tenantId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      : Promise.resolve([]),
    prisma.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { name: true, businessInfo: true },
    }),
  ]);

  return {
    hasAiConfig: true,
    tenantId,
    tenantName: tenant.name,
    contactId: 'simulacion',
    actionsEnabled: actionsActive,
    enabledBuiltInActions:
      actionsActive && Array.isArray(agentProfile.enabledBuiltInActions)
        ? agentProfile.enabledBuiltInActions.filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
    customActions: customActions.map((action) => ({
      name: action.name,
      description: action.description,
      paramsSchema: action.paramsSchema,
    })),
    autonomyLevel: agentProfile.autonomyLevel,
    systemPrompt: agentProfile.systemPrompt,
    knowledgeBase: agentProfile.knowledgeBase,
    escalationRules: agentProfile.escalationRules,
    businessInfo: tenant.businessInfo ?? {},
    assistantSettings: agentProfile.assistantSettings ?? {},
    messages,
    channelType: 'webchat',
    contactName: 'Simulación',
    contactExternalId: 'simulacion',
  };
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

function profileData(body: AgentProfileBody) {
  return {
    name: body.name.trim(),
    role: body.role,
    systemPrompt: body.systemPrompt ?? '',
    knowledgeBase: body.knowledgeBase as Prisma.InputJsonValue,
    escalationRules: body.escalationRules as Prisma.InputJsonValue,
    ...(body.autonomyLevel ? { autonomyLevel: body.autonomyLevel } : {}),
    ...(body.actionsEnabled !== undefined ? { actionsEnabled: body.actionsEnabled } : {}),
    ...(body.enabledBuiltInActions !== undefined
      ? { enabledBuiltInActions: body.enabledBuiltInActions as Prisma.InputJsonValue }
      : {}),
    ...(body.assistantSettings !== undefined
      ? { assistantSettings: body.assistantSettings as Prisma.InputJsonValue }
      : {}),
  };
}

export async function registerAgentProfileRoutes(
  app: FastifyInstance,
  options: AgentProfileRouteOptions = {},
): Promise<void> {
  await app.register(async (app) => {
    app.addHook('preHandler', requireProduct('crm'));

  app.get('/business-info', async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    try {
      const tenant = await prisma.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { businessInfo: true },
      });
      return { businessInfo: tenant.businessInfo ?? {} };
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });

  app.put<{ Body: { businessInfo: BusinessInfoBody } }>(
    '/business-info',
    { schema: { body: businessInfoBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        if (!(await isTenantAdmin(request.user.userId, tenantId))) {
          return reply.code(403).send({ error: 'forbidden' });
        }

        const updated = await prisma.tenant.update({
          where: { id: tenantId },
          data: { businessInfo: request.body.businessInfo as Prisma.InputJsonValue },
          select: { businessInfo: true },
        });
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'business_info.updated',
          entityType: 'tenant',
          entityId: tenantId,
        });
        return { businessInfo: updated.businessInfo ?? {} };
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.get('/agent-profiles', async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    try {
      return await prisma.agentProfile.findMany({
        where: { tenantId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: agentProfileSelect,
      });
    } catch (error) {
      if (sendDataError(error, reply)) {
        return;
      }
      throw error;
    }
  });

  app.post<{ Body: AgentProfileBody }>(
    '/agent-profiles',
    { schema: { body: createBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const data = profileData(request.body);
      if (!data.name) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      if (data.actionsEnabled === true && (data.autonomyLevel ?? 'auto_resolve') !== 'auto_resolve') {
        return reply.code(400).send(ACTIONS_REQUIRE_AUTO_RESOLVE);
      }

      try {
        const created = await prisma.$transaction(async (tx) => {
          const existing = await tx.agentProfile.count({ where: { tenantId } });
          return tx.agentProfile.create({
            data: {
              tenantId,
              ...data,
              autonomyLevel: data.autonomyLevel ?? 'auto_resolve',
              // El primero del tenant siempre queda como default, aunque el body pida otra cosa.
              isDefault: existing === 0,
            },
            select: agentProfileSelect,
          });
        });
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'agent_profile.created',
          entityType: 'agent_profile',
          entityId: created.id,
          metadata: { name: created.name, role: created.role },
        });
        return reply.code(201).send(created);
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.put<{ Params: AgentProfileParams; Body: AgentProfileUpdateBody }>(
    '/agent-profiles/:id',
    { schema: { params: idParamsSchema, body: updateBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const data = profileData(request.body);
      if (!data.name) {
        return reply.code(400).send({ error: 'invalid_body' });
      }

      try {
        const updated = await prisma.$transaction(async (tx) => {
          const existing = await tx.agentProfile.findFirst({
            where: { id: request.params.id, tenantId },
            select: { id: true, isDefault: true, autonomyLevel: true },
          });
          if (!existing) {
            return null;
          }

          // Si el perfil deja de ser auto_resolve y el body no dice nada de las acciones,
          // se apagan para no dejar un perfil con acciones y sin autonomía.
          const level = data.autonomyLevel ?? existing.autonomyLevel;
          if (level !== 'auto_resolve') {
            if (data.actionsEnabled === true) {
              return 'actions_require_auto_resolve' as const;
            }
            data.actionsEnabled = false;
          }

          const isDefault = request.body.isDefault ? true : existing.isDefault;
          if (isDefault) {
            await tx.agentProfile.updateMany({
              where: { tenantId, isDefault: true, id: { not: existing.id } },
              data: { isDefault: false },
            });
          }

          return tx.agentProfile.update({
            where: { id: existing.id },
            data: { ...data, isDefault },
            select: agentProfileSelect,
          });
        });

        if (updated === 'actions_require_auto_resolve') {
          return reply.code(400).send(ACTIONS_REQUIRE_AUTO_RESOLVE);
        }
        if (!updated) {
          return reply.code(404).send({ error: 'agent_profile_not_found' });
        }
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'agent_profile.updated',
          entityType: 'agent_profile',
          entityId: updated.id,
          metadata: { name: updated.name },
        });
        return updated;
      } catch (error) {
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: AgentProfileParams }>(
    '/agent-profiles/:id',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        const profiles = await prisma.agentProfile.findMany({
          where: { tenantId },
          select: { id: true, isDefault: true, name: true },
        });
        const target = profiles.find((profile) => profile.id === request.params.id);
        if (!target) {
          return reply.code(404).send({ error: 'agent_profile_not_found' });
        }
        if (profiles.length <= 1) {
          return reply.code(409).send({
            error: 'last_agent_profile',
            message: 'No se puede borrar el único perfil del equipo.',
          });
        }
        if (target.isDefault) {
          return reply.code(409).send({
            error: 'cannot_delete_default',
            message: 'Marcá otro perfil como predeterminado antes de borrar este.',
          });
        }

        await prisma.agentProfile.delete({ where: { id: target.id } });
        await recordAudit({
          tenantId,
          actorUserId: request.user.userId,
          action: 'agent_profile.deleted',
          entityType: 'agent_profile',
          entityId: target.id,
          metadata: { name: target.name },
        });
        return reply.code(200).send({ ok: true });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2025'
        ) {
          return reply.code(404).send({ error: 'agent_profile_not_found' });
        }
        if (sendDataError(error, reply)) {
          return;
        }
        throw error;
      }
    },
  );

  app.post<{ Params: AgentProfileParams; Body: SimulateBody }>(
    '/agent-profiles/:id/simulate',
    { schema: { params: idParamsSchema, body: simulateBodySchema } },
    async (request, reply) => {
      const tenantId = request.tenantId;
      if (!tenantId) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      try {
        if (!(await isTenantAdmin(request.user.userId, tenantId))) {
          return reply.code(403).send({ error: 'forbidden' });
        }

        const profile = await prisma.agentProfile.findFirst({
          where: { id: request.params.id, tenantId },
        });
        if (!profile) {
          return reply.code(404).send({ error: 'agent_profile_not_found' });
        }

        const context = await buildSimulationContext(tenantId, profile, request.body.messages);
        return await AIEngineService.generateReply('simulacion', {
          loadContext: async () => context,
          executeAction: executeActionSimulated,
          ...(options.complete ? { complete: options.complete } : {}),
        });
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
