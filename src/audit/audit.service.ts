import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Tx } from 'src/ledger/ledger.service';

export type AuditAction =
  | 'ACCOUNT_CREATED'
  | 'ACCOUNT_UPDATED'
  | 'ACCOUNT_DELETED'
  | 'ENTRY_CREATED'
  | 'ENTRY_EDITED'
  | 'ENTRY_VOIDED'
  | 'RECONCILIATION_CREATED'
  | 'RECONCILIATION_REVERSED'
  | 'CATEGORY_CREATED'
  | 'TEMPLATE_CREATED'
  | 'TEMPLATE_DELETED'
  | 'INSTALLMENT_PLAN_CREATED'
  | 'INSTALLMENT_PLAN_CANCELLED'
  | 'CARD_STATEMENT_PAID'
  | 'CARD_STATEMENT_UNMARKED';

/**
 * Registro de auditoría. Se escribe dentro de la misma transacción que el cambio,
 * así no puede existir un cambio sin su registro (ni viceversa).
 */
@Injectable()
export class AuditService {
  async record(
    tx: Tx,
    userId: string,
    action: AuditAction,
    entityType: string,
    entityId: string,
    before?: unknown,
    after?: unknown,
  ) {
    await tx.auditLog.create({
      data: {
        userId,
        action,
        entityType,
        entityId,
        before: toJson(before),
        after: toJson(after),
      },
    });
  }
}

function toJson(v: unknown): Prisma.InputJsonValue | undefined {
  if (v === undefined || v === null) return undefined;
  // Decimal y Date se serializan a string vía toJSON.
  return JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;
}
