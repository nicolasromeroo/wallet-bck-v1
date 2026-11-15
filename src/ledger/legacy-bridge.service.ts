import { Injectable, Logger } from '@nestjs/common';
import { Gasto, Sueldo } from '@prisma/client';
import { UNCATEGORIZED } from './default-categories';
import { EntryWithPostings, LedgerService, Tx } from './ledger.service';
import { roundCents } from './money';

export const LEGACY_ACCOUNT_NAME = 'Cuenta principal';
const LEGACY_CURRENCY = 'ARS';

export type SyncResult =
  | { status: 'posted'; entry: EntryWithPostings }
  | { status: 'skipped'; reason: string };

/**
 * Puente entre el modelo legacy (Gasto/Sueldo con saldo global) y el ledger.
 *
 * - Las pantallas viejas siguen escribiendo en Gasto/Sueldo; cada escritura se
 *   refleja en el ledger dentro de la MISMA transacción.
 * - Todo lo legacy vive en la "Cuenta principal" del usuario.
 * - Es idempotente: sincronizar dos veces el mismo Gasto no duplica (legacyGastoId es único).
 */
@Injectable()
export class LegacyBridgeService {
  private readonly logger = new Logger(LegacyBridgeService.name);

  constructor(private readonly ledger: LedgerService) {}

  async primaryAccount(tx: Tx, userId: string) {
    await this.ledger.ensureUserSetup(tx, userId, LEGACY_CURRENCY);
    const existing = await tx.financialAccount.findFirst({
      where: { userId, isLegacyDefault: true },
      include: { ledgerAccount: true },
    });
    if (existing) return existing;

    // Si el usuario ya tiene una cuenta con ese nombre (creada a mano), se agrega un sufijo.
    const taken = await tx.financialAccount.count({
      where: { userId, name: LEGACY_ACCOUNT_NAME },
    });
    return tx.financialAccount.create({
      data: {
        userId,
        name: taken
          ? `${LEGACY_ACCOUNT_NAME} (histórico)`
          : LEGACY_ACCOUNT_NAME,
        type: 'CASH',
        currency: LEGACY_CURRENCY,
        isLegacyDefault: true,
        icon: 'wallet',
        ledgerAccount: {
          create: { userId, currency: LEGACY_CURRENCY, kind: 'ASSET' },
        },
      },
      include: { ledgerAccount: true },
    });
  }

  /** Categoría de gasto por slug; si el slug legacy no existe, se crea (sin perder el dato). */
  private async expenseCategory(tx: Tx, userId: string, raw: string | null) {
    const slug = (raw ?? '').trim().toUpperCase() || UNCATEGORIZED;
    const found = await tx.category.findUnique({
      where: { userId_kind_slug: { userId, kind: 'EXPENSE', slug } },
      select: { id: true },
    });
    if (found) return found.id;
    const name =
      slug.charAt(0) + slug.slice(1).toLowerCase().replace(/_/g, ' ');
    const created = await tx.category.upsert({
      where: { userId_kind_slug: { userId, kind: 'EXPENSE', slug } },
      update: {},
      create: { userId, kind: 'EXPENSE', slug, name },
      select: { id: true },
    });
    return created.id;
  }

  private async incomeCategory(tx: Tx, userId: string, tipo: string) {
    const slug = ['SUELDO', 'FREELANCE', 'BONO'].includes(tipo)
      ? tipo
      : 'OTROS';
    return this.ledger.categoryBySlug(tx, userId, 'INCOME', slug);
  }

  private async activeEntry(
    tx: Tx,
    where: { legacyGastoId: string } | { legacySueldoId: string },
  ) {
    return tx.journalEntry.findFirst({ where: { ...where, voidedAt: null } });
  }

  /** Crea o reemplaza el asiento del Gasto. Debe llamarse en la misma tx que la escritura legacy. */
  async syncGasto(tx: Tx, gasto: Gasto): Promise<SyncResult> {
    const amount = roundCents(gasto.monto);
    const previous = await this.activeEntry(tx, { legacyGastoId: gasto.id });
    if (previous)
      await this.ledger.reverseEntry(tx, gasto.userId, previous.id, 'Edición');
    if (amount.lte(0)) {
      return {
        status: 'skipped',
        reason: `monto no positivo (${gasto.monto})`,
      };
    }

    const acc = await this.primaryAccount(tx, gasto.userId);
    const categoryId = await this.expenseCategory(
      tx,
      gasto.userId,
      gasto.categoria,
    );
    const expensesId = await this.ledger.systemAccountId(
      tx,
      gasto.userId,
      'EXPENSES',
      LEGACY_CURRENCY,
    );
    const entry = await this.ledger.postEntry(tx, {
      userId: gasto.userId,
      type: 'EXPENSE',
      date: gasto.fecha,
      description: gasto.descripcion,
      needsReview: !gasto.categoria,
      legacyGastoId: gasto.id,
      supersedesId: previous?.id ?? null,
      postings: [
        {
          ledgerAccountId: acc.ledgerAccount!.id,
          amount: amount.negated(),
          currency: LEGACY_CURRENCY,
        },
        {
          ledgerAccountId: expensesId,
          amount,
          currency: LEGACY_CURRENCY,
          categoryId,
        },
      ],
    });
    return { status: 'posted', entry };
  }

  async syncSueldo(tx: Tx, sueldo: Sueldo): Promise<SyncResult> {
    const amount = roundCents(sueldo.monto);
    const previous = await this.activeEntry(tx, { legacySueldoId: sueldo.id });
    if (previous)
      await this.ledger.reverseEntry(tx, sueldo.userId, previous.id, 'Edición');
    if (amount.lte(0)) {
      return {
        status: 'skipped',
        reason: `monto no positivo (${sueldo.monto})`,
      };
    }

    const acc = await this.primaryAccount(tx, sueldo.userId);
    const incomeId = await this.ledger.systemAccountId(
      tx,
      sueldo.userId,
      'INCOME',
      LEGACY_CURRENCY,
    );
    const entry = await this.ledger.postEntry(tx, {
      userId: sueldo.userId,
      type: 'INCOME',
      date: sueldo.fecha,
      description:
        sueldo.tipo === 'SUELDO'
          ? 'Sueldo'
          : `Ingreso ${sueldo.tipo.toLowerCase()}`,
      legacySueldoId: sueldo.id,
      supersedesId: previous?.id ?? null,
      postings: [
        {
          ledgerAccountId: acc.ledgerAccount!.id,
          amount,
          currency: LEGACY_CURRENCY,
        },
        {
          ledgerAccountId: incomeId,
          amount: amount.negated(),
          currency: LEGACY_CURRENCY,
          categoryId: await this.incomeCategory(tx, sueldo.userId, sueldo.tipo),
        },
      ],
    });
    return { status: 'posted', entry };
  }

  async removeGasto(tx: Tx, userId: string, gastoId: string) {
    const e = await this.activeEntry(tx, { legacyGastoId: gastoId });
    if (e) await this.ledger.reverseEntry(tx, userId, e.id, 'Eliminado');
  }

  async removeSueldo(tx: Tx, userId: string, sueldoId: string) {
    const e = await this.activeEntry(tx, { legacySueldoId: sueldoId });
    if (e) await this.ledger.reverseEntry(tx, userId, e.id, 'Eliminado');
  }
}
