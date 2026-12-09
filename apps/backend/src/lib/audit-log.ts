import { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';

export interface RecordAuditParams {
  tenantId: string;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  metadata?: Record<string, unknown>;
}

type AuditInsert = (params: RecordAuditParams) => Promise<void>;

async function insertAudit(params: RecordAuditParams): Promise<void> {
  await prisma.auditLog.create({
    data: {
      tenantId: params.tenantId,
      actorUserId: params.actorUserId ?? null,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      metadata: (params.metadata ?? {}) as Prisma.InputJsonValue,
    },
  });
}

let insertAuditRow: AuditInsert = insertAudit;

/** Solo para tests: reemplaza la escritura. `null` vuelve a Prisma. */
export function setAuditInsertForTests(insert: AuditInsert | null): void {
  insertAuditRow = insert ?? insertAudit;
}

/**
 * Deja un registro append-only de un cambio que ya ocurrió.
 * Nunca tira: un fallo al auditar no puede hacer fallar la operación real
 * que lo llamó. Mismo criterio que `notifyEscalation`.
 */
export async function recordAudit(params: RecordAuditParams): Promise<void> {
  try {
    await insertAuditRow(params);
  } catch (error) {
    console.error(
      `No se pudo registrar la auditoría ${params.action} de ${params.entityType} ${params.entityId}`,
      error,
    );
  }
}
