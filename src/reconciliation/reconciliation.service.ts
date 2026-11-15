import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  IsDateString,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Reconciliation } from '@prisma/client';
import { AuditService } from 'src/audit/audit.service';
import {
  ENTRY_INCLUDE,
  EntryWithPostings,
  LedgerService,
} from 'src/ledger/ledger.service';
import { Decimal, IsMoney, ZERO, money, toApi } from 'src/ledger/money';
import { presentEntry } from 'src/ledger/presenters';
import { PrismaService } from 'src/prisma/prisma.service';

export class ReconcileDto {
  @ApiProperty()
  @IsUUID()
  accountId!: string;

  @ApiProperty({
    example: '138000.00',
    description:
      'Saldo real observado. En tarjetas de crédito: deuda real (positiva).',
  })
  @IsMoney({ allowNegative: true })
  observedBalance!: string;

  @ApiPropertyOptional({
    description: 'Momento del saldo observado (default: ahora).',
  })
  @IsOptional()
  @IsDateString()
  asOf?: string;

  @ApiPropertyOptional({ example: 'No encuentro el gasto' })
  @IsOptional()
  @IsString()
  @MaxLength(140)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

/** Ventana para sugerir posibles duplicados: mismo importe y cuenta, ±3 días. */
const DUPLICATE_WINDOW_DAYS = 3;
/** Diferencias en N conciliaciones dentro de 90 días se consideran recurrentes. */
const RECURRING_THRESHOLD = 3;

@Injectable()
export class ReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Convención de la API: el usuario piensa en "saldo" (activo) o "deuda" (tarjeta).
   * El ledger guarda la deuda como saldo negativo; esto traduce entre ambos.
   */
  private toRaw(isLiability: boolean, display: Decimal) {
    return isLiability ? display.negated() : display;
  }
  private toDisplay(isLiability: boolean, raw: Decimal) {
    return isLiability ? raw.negated() : raw;
  }

  private present(
    r: Reconciliation,
    isLiability: boolean,
    adjustmentEntryId?: string | null,
  ) {
    return {
      id: r.id,
      accountId: r.financialAccountId,
      asOf: r.asOf.toISOString(),
      // Valores en convención del usuario (deuda positiva en tarjetas).
      computedBalance: toApi(this.toDisplay(isLiability, r.computedBalance)),
      observedBalance: toApi(this.toDisplay(isLiability, r.observedBalance)),
      difference: toApi(this.toDisplay(isLiability, r.difference)),
      status: r.status,
      reason: r.reason,
      notes: r.notes,
      reversedAt: r.reversedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      adjustmentEntryId: adjustmentEntryId ?? null,
    };
  }

  /**
   * Vista previa sin efectos: saldo calculado, diferencia, movimientos recientes y
   * posibles duplicados, para que el usuario busque la causa antes de ajustar.
   */
  async preview(
    userId: string,
    accountId: string,
    observed?: string,
    asOfRaw?: string,
  ) {
    const acc = await this.ledger.getOwnedAccount(
      this.prisma,
      userId,
      accountId,
    );
    const isLiability = acc.ledgerAccount.kind === 'LIABILITY';
    const asOf = asOfRaw ? new Date(asOfRaw) : new Date();
    const computedRaw = await this.ledger.balance(
      this.prisma,
      acc.ledgerAccount.id,
      asOf,
    );
    const computed = this.toDisplay(isLiability, computedRaw);
    const diff =
      observed !== undefined ? money(observed).minus(computed) : null;

    const last = await this.prisma.reconciliation.findFirst({
      where: {
        userId,
        financialAccountId: accountId,
        status: { not: 'REVERSED' },
      },
      orderBy: { asOf: 'desc' },
    });

    const since = last?.asOf ?? new Date(asOf.getTime() - 30 * 86_400_000);
    const recent = await this.prisma.journalEntry.findMany({
      where: {
        userId,
        voidedAt: null,
        type: { not: 'REVERSAL' },
        date: { gte: since, lte: asOf },
        postings: { some: { ledgerAccountId: acc.ledgerAccount.id } },
      },
      include: ENTRY_INCLUDE,
      orderBy: { date: 'desc' },
      take: 50,
    });

    return {
      account: {
        id: acc.id,
        name: acc.name,
        kind: acc.ledgerAccount.kind,
        currency: acc.currency,
      },
      asOf: asOf.toISOString(),
      computedBalance: toApi(computed),
      observedBalance: observed !== undefined ? toApi(money(observed)) : null,
      difference: diff ? toApi(diff) : null,
      lastReconciliation: last ? this.present(last, isLiability) : null,
      recentMovementsSince: since.toISOString(),
      recentMovements: recent.map(presentEntry),
      possibleDuplicates: this.findDuplicates(recent),
    };
  }

  /** Pares de compras con el mismo total en la misma cuenta separadas por ≤ 3 días. */
  private findDuplicates(entries: EntryWithPostings[]) {
    const expenses = entries
      .filter((e) => e.type === 'EXPENSE')
      .map(presentEntry);
    const pairs: { a: string; b: string; total: string; daysApart: number }[] =
      [];
    for (let i = 0; i < expenses.length; i++) {
      for (let j = i + 1; j < expenses.length; j++) {
        const a = expenses[i];
        const b = expenses[j];
        const days =
          Math.abs(Date.parse(a.date) - Date.parse(b.date)) / 86_400_000;
        if (a.total === b.total && days <= DUPLICATE_WINDOW_DAYS) {
          pairs.push({
            a: a.id,
            b: b.id,
            total: a.total,
            daysApart: Math.round(days * 10) / 10,
          });
        }
      }
    }
    return pairs;
  }

  /**
   * Registra una conciliación. Si el saldo observado difiere del calculado, crea un
   * asiento RECONCILIATION_ADJUSTMENT contra la cuenta de patrimonio "Ajustes de
   * conciliación": cambia el saldo de la cuenta sin generar un gasto de consumo.
   *
   * Es naturalmente idempotente: repetir la misma conciliación encuentra diferencia 0
   * y queda registrada como BALANCED sin nuevo ajuste.
   */
  async reconcile(userId: string, dto: ReconcileDto) {
    const asOf = dto.asOf ? new Date(dto.asOf) : new Date();
    if (asOf.getTime() > Date.now() + 60_000) {
      throw new BadRequestException('No se puede conciliar con fecha futura.');
    }

    return this.ledger.transaction(async (tx) => {
      const acc = await this.ledger.getOwnedAccount(tx, userId, dto.accountId);
      const isLiability = acc.ledgerAccount.kind === 'LIABILITY';
      const currency = acc.currency;

      // Bloquear ANTES de leer el saldo: nadie puede mover la cuenta en el medio.
      await this.ledger.lockLedgerAccounts(tx, [acc.ledgerAccount.id]);
      const computed = await this.ledger.balance(
        tx,
        acc.ledgerAccount.id,
        asOf,
      );
      const observed = this.toRaw(isLiability, money(dto.observedBalance));
      const difference = observed.minus(computed);

      const rec = await tx.reconciliation.create({
        data: {
          userId,
          financialAccountId: acc.id,
          asOf,
          computedBalance: computed,
          observedBalance: observed,
          difference,
          status: difference.isZero() ? 'BALANCED' : 'ADJUSTED',
          reason: dto.reason,
          notes: dto.notes,
        },
      });

      let entryId: string | null = null;
      if (!difference.isZero()) {
        const equityId = await this.ledger.systemAccountId(
          tx,
          userId,
          'RECONCILIATION',
          currency,
        );
        const entry = await this.ledger.postEntry(tx, {
          userId,
          type: 'RECONCILIATION_ADJUSTMENT',
          date: asOf,
          description: `Corrección de saldo · ${acc.name}`,
          notes: dto.reason ?? null,
          reconciliationId: rec.id,
          postings: [
            {
              ledgerAccountId: acc.ledgerAccount.id,
              amount: difference,
              currency,
            },
            {
              ledgerAccountId: equityId,
              amount: difference.negated(),
              currency,
            },
          ],
        });
        entryId = entry.id;
      }
      await this.audit.record(
        tx,
        userId,
        'RECONCILIATION_CREATED',
        'Reconciliation',
        rec.id,
        null,
        {
          ...rec,
          adjustmentEntryId: entryId,
        },
      );
      return this.present(rec, isLiability, entryId);
    });
  }

  async history(userId: string, accountId?: string) {
    const rows = await this.prisma.reconciliation.findMany({
      where: { userId, ...(accountId && { financialAccountId: accountId }) },
      include: {
        adjustmentEntry: { select: { id: true } },
        financialAccount: { select: { type: true } },
      },
      orderBy: [{ asOf: 'desc' }, { createdAt: 'desc' }],
      take: 200,
    });
    return rows.map((r) =>
      this.present(
        r,
        r.financialAccount.type === 'CREDIT_CARD',
        r.adjustmentEntry?.id,
      ),
    );
  }

  /** Revierte un ajuste: contrapartida auditable; la conciliación queda REVERSED. */
  async reverse(userId: string, id: string) {
    return this.ledger.transaction(async (tx) => {
      const rec = await tx.reconciliation.findFirst({
        where: { id, userId },
        include: {
          adjustmentEntry: true,
          financialAccount: { select: { type: true } },
        },
      });
      if (!rec) throw new NotFoundException('Revisión de saldo no encontrada.');
      if (rec.status !== 'ADJUSTED' || !rec.adjustmentEntry) {
        throw new ConflictException(
          'Esta revisión no tiene una corrección para deshacer.',
        );
      }
      await this.ledger.reverseEntry(
        tx,
        userId,
        rec.adjustmentEntry.id,
        'Corrección deshecha',
      );
      const updated = await tx.reconciliation.update({
        where: { id },
        data: { status: 'REVERSED', reversedAt: new Date() },
      });
      await this.audit.record(
        tx,
        userId,
        'RECONCILIATION_REVERSED',
        'Reconciliation',
        id,
        rec,
        updated,
      );
      return this.present(
        updated,
        rec.financialAccount.type === 'CREDIT_CARD',
        rec.adjustmentEntry.id,
      );
    });
  }

  /**
   * Informe de diferencias no explicadas: ajustes vigentes por cuenta en el período,
   * y alerta si una cuenta acumula ajustes recurrentes en los últimos 90 días.
   */
  async unexplainedReport(userId: string, from: string, to: string) {
    const rows = await this.prisma.reconciliation.findMany({
      where: {
        userId,
        status: 'ADJUSTED',
        asOf: { gte: new Date(from), lte: new Date(to) },
      },
      include: {
        financialAccount: {
          select: { id: true, name: true, type: true, currency: true },
        },
      },
    });
    const since90 = new Date(Date.now() - 90 * 86_400_000);
    const recentCounts = await this.prisma.reconciliation.groupBy({
      by: ['financialAccountId'],
      where: { userId, status: 'ADJUSTED', asOf: { gte: since90 } },
      _count: { _all: true },
    });
    const recurring = new Map(
      recentCounts.map((r) => [r.financialAccountId, r._count._all]),
    );

    const byAccount = new Map<
      string,
      {
        account: (typeof rows)[number]['financialAccount'];
        net: Decimal;
        count: number;
      }
    >();
    for (const r of rows) {
      const isLiability = r.financialAccount.type === 'CREDIT_CARD';
      const cur = byAccount.get(r.financialAccountId) ?? {
        account: r.financialAccount,
        net: ZERO,
        count: 0,
      };
      cur.net = cur.net.plus(this.toDisplay(isLiability, r.difference));
      cur.count++;
      byAccount.set(r.financialAccountId, cur);
    }
    return [...byAccount.values()].map((v) => ({
      account: v.account,
      adjustments: v.count,
      netDifference: toApi(v.net),
      adjustmentsLast90Days: recurring.get(v.account.id) ?? 0,
      recurringAlert: (recurring.get(v.account.id) ?? 0) >= RECURRING_THRESHOLD,
    }));
  }
}
