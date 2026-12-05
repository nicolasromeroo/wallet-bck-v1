import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from 'src/audit/audit.service';
import {
  INTEREST_TAG,
  InstallmentsService,
  PlanSpec,
} from 'src/cards/installments.service';
import { INTEREST, UNCATEGORIZED } from 'src/ledger/default-categories';
import {
  ENTRY_INCLUDE,
  EntryInput,
  EntryWithPostings,
  LedgerService,
  PostingInput,
  Tx,
} from 'src/ledger/ledger.service';
import { Decimal, ZERO, money, toApi } from 'src/ledger/money';
import { presentEntry } from 'src/ledger/presenters';
import { SplitError, allocateSplit } from 'src/ledger/split';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  CreateCategoryDto,
  CreateExpenseDto,
  CreateIncomeDto,
  CreateTemplateDto,
  ListTransactionsQueryDto,
  OptionalPeriodQueryDto,
  PeriodQueryDto,
} from './dto/transactions.dto';

/** Datos extra que conserva un asiento al ser reemplazado por una edición. */
interface Carry {
  supersedesId?: string;
  legacyGastoId?: string | null;
  legacySueldoId?: string | null;
  idempotencyKey?: string;
}

/** Asiento listo para postear, con el plan de cuotas si es una compra con tarjeta. */
type BuiltEntry = EntryInput & { plan?: PlanSpec | null };

@Injectable()
export class TransactionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly installments: InstallmentsService,
  ) {}

  // ─── Construcción de asientos ────────────────────────────────────────────

  /**
   * Compra (posiblemente dividida): la cuenta se acredita UNA vez por el total y
   * cada línea debita la cuenta de gastos con su categoría.
   * Con tarjeta de crédito: arma el plan de cuotas y, si hay recargo, agrega un
   * renglón de intereses; la tarjeta se acredita por contado + intereses.
   */
  async buildExpense(
    tx: Tx,
    userId: string,
    dto: CreateExpenseDto,
    carry: Carry = {},
  ): Promise<BuiltEntry> {
    const acc = await this.ledger.getOwnedAccount(tx, userId, dto.accountId);
    const currency = acc.currency;
    const total = money(dto.total);
    if (total.lte(0))
      throw new BadRequestException('El total debe ser mayor a 0.');

    const expensesId = await this.ledger.systemAccountId(
      tx,
      userId,
      'EXPENSES',
      currency,
    );
    const lines = dto.lines ?? [];
    const needsReview = lines.length === 0;

    let linePostings: PostingInput[];
    if (needsReview) {
      linePostings = [
        {
          ledgerAccountId: expensesId,
          amount: total,
          currency,
          categoryId: await this.ledger.categoryBySlug(
            tx,
            userId,
            'EXPENSE',
            UNCATEGORIZED,
          ),
        },
      ];
    } else {
      let amounts: Decimal[];
      try {
        amounts = allocateSplit(
          total,
          lines.map((l) => ({
            amount: l.amount !== undefined ? money(l.amount) : undefined,
            percentage:
              l.percentage !== undefined ? money(l.percentage) : undefined,
            remainder: l.remainder || undefined,
          })),
        );
      } catch (e) {
        if (e instanceof SplitError) {
          throw new BadRequestException({
            message: e.message,
            code: e.code,
            ...e.details,
          });
        }
        throw e;
      }
      const cats = await tx.category.findMany({
        where: {
          id: { in: lines.map((l) => l.categoryId) },
          userId,
          kind: 'EXPENSE',
        },
        select: { id: true },
      });
      const valid = new Set(cats.map((c) => c.id));
      if (lines.some((l) => !valid.has(l.categoryId))) {
        throw new NotFoundException('Categoría de gasto no encontrada.');
      }
      linePostings = lines.map((l, i) => ({
        ledgerAccountId: expensesId,
        amount: amounts[i],
        currency,
        categoryId: l.categoryId,
        description: l.description ?? null,
        quantity: l.quantity ? money(l.quantity) : null,
        tags: l.tags ?? [],
      }));
    }

    const date = dto.date ? new Date(dto.date) : new Date();
    const plan = this.installments.planForExpense(
      acc,
      total,
      date,
      dto.description.trim(),
      dto.merchant?.trim() || null,
      dto.installments,
    );
    const interest = plan ? plan.totalAmount.minus(plan.principal) : ZERO;
    if (interest.gt(0)) {
      linePostings.push({
        ledgerAccountId: expensesId,
        amount: interest,
        currency,
        categoryId: await this.ledger.categoryBySlug(
          tx,
          userId,
          'EXPENSE',
          INTEREST,
        ),
        description: `Intereses · ${plan!.count} cuotas`,
        tags: [INTEREST_TAG],
      });
    }

    const input: BuiltEntry = {
      userId,
      type: 'EXPENSE',
      date,
      description: dto.description.trim(),
      merchant: dto.merchant?.trim() || null,
      notes: dto.notes ?? null,
      needsReview,
      ...carry,
      postings: [
        {
          ledgerAccountId: acc.ledgerAccount.id,
          amount: total.plus(interest).negated(),
          currency,
        },
        ...linePostings,
      ],
      plan,
    };
    return input;
  }

  async buildIncome(
    tx: Tx,
    userId: string,
    dto: CreateIncomeDto,
    carry: Carry = {},
  ) {
    const acc = await this.ledger.getOwnedAccount(tx, userId, dto.accountId);
    const currency = acc.currency;
    const amount = money(dto.amount);
    if (amount.lte(0))
      throw new BadRequestException('El importe debe ser mayor a 0.');
    let categoryId = dto.categoryId;
    if (categoryId) {
      const ok = await tx.category.count({
        where: { id: categoryId, userId, kind: 'INCOME' },
      });
      if (!ok)
        throw new NotFoundException('Categoría de ingreso no encontrada.');
    } else {
      categoryId = await this.ledger.categoryBySlug(
        tx,
        userId,
        'INCOME',
        'OTROS',
      );
    }
    const input: EntryInput = {
      userId,
      type: 'INCOME',
      date: dto.date ? new Date(dto.date) : new Date(),
      description: dto.description.trim(),
      notes: dto.notes ?? null,
      ...carry,
      postings: [
        { ledgerAccountId: acc.ledgerAccount.id, amount, currency },
        {
          ledgerAccountId: await this.ledger.systemAccountId(
            tx,
            userId,
            'INCOME',
            currency,
          ),
          amount: amount.negated(),
          currency,
          categoryId,
        },
      ],
    };
    return input;
  }

  // ─── Comandos ────────────────────────────────────────────────────────────

  async createExpense(userId: string, dto: CreateExpenseDto, key?: string) {
    return this.create(userId, key, (tx) =>
      this.buildExpense(tx, userId, dto, { idempotencyKey: key }),
    );
  }

  async createIncome(userId: string, dto: CreateIncomeDto, key?: string) {
    return this.create(userId, key, (tx) =>
      this.buildIncome(tx, userId, dto, { idempotencyKey: key }),
    );
  }

  private async create(
    userId: string,
    key: string | undefined,
    build: (tx: Tx) => Promise<BuiltEntry>,
  ) {
    const { entry, replayed } = await this.ledger.idempotent(userId, key, () =>
      this.ledger.transaction(async (tx) => {
        const input = await build(tx);
        const entry = await this.ledger.postEntry(tx, input);
        if (input.plan)
          await this.installments.createPlan(
            tx,
            userId,
            entry.id,
            input.plan,
            'PURCHASE',
          );
        await this.audit.record(
          tx,
          userId,
          'ENTRY_CREATED',
          'JournalEntry',
          entry.id,
          null,
          entry,
        );
        return entry;
      }),
    );
    return { ...presentEntry(entry), replayed };
  }

  /**
   * Edición: anula el asiento vigente con un reverso y crea uno nuevo que lo reemplaza.
   * Todo en una transacción: nunca quedan ambos activos ni ninguno.
   */
  async editExpense(userId: string, id: string, dto: CreateExpenseDto) {
    return this.edit(userId, id, 'EXPENSE', (tx, carry) =>
      this.buildExpense(tx, userId, dto, carry),
    );
  }

  async editIncome(userId: string, id: string, dto: CreateIncomeDto) {
    return this.edit(userId, id, 'INCOME', (tx, carry) =>
      this.buildIncome(tx, userId, dto, carry),
    );
  }

  private async edit(
    userId: string,
    id: string,
    type: 'EXPENSE' | 'INCOME',
    build: (tx: Tx, carry: Carry) => Promise<BuiltEntry>,
  ) {
    const entry = await this.ledger.transaction(async (tx) => {
      const current = await tx.journalEntry.findFirst({
        where: { id, userId },
      });
      if (!current) throw new NotFoundException('Movimiento no encontrado.');
      if (current.type !== type) {
        throw new BadRequestException(`Este movimiento no es de tipo ${type}.`);
      }
      if (current.voidedAt) {
        throw new ConflictException(
          'El movimiento fue anulado o ya fue editado.',
        );
      }
      await this.ledger.reverseEntry(tx, userId, id, 'Edición');
      const input = await build(tx, {
        supersedesId: id,
        legacyGastoId: current.legacyGastoId,
        legacySueldoId: current.legacySueldoId,
      });
      const next = await this.ledger.postEntry(tx, input);
      if (type === 'EXPENSE')
        await this.installments.rebuildForEdit(
          tx,
          userId,
          id,
          next.id,
          input.plan ?? null,
        );
      await this.audit.record(
        tx,
        userId,
        'ENTRY_EDITED',
        'JournalEntry',
        next.id,
        { id },
        next,
      );
      return next;
    });
    return presentEntry(entry);
  }

  async void(userId: string, id: string) {
    const reversal = await this.ledger.transaction(async (tx) => {
      const current = await tx.journalEntry.findFirst({
        where: { id, userId },
      });
      if (!current) throw new NotFoundException('Movimiento no encontrado.');
      if (current.type === 'RECONCILIATION_ADJUSTMENT') {
        throw new BadRequestException(
          'Las correcciones de saldo se deshacen desde "Revisar saldo" de la cuenta.',
        );
      }
      const r = await this.ledger.reverseEntry(tx, userId, id);
      // Compra con tarjeta (o deuda en cuotas): el plan deja de contar en los resúmenes.
      await this.installments.cancelForEntry(tx, id);
      await this.audit.record(
        tx,
        userId,
        'ENTRY_VOIDED',
        'JournalEntry',
        id,
        current,
        {
          reversalId: r.id,
        },
      );
      return r;
    });
    return presentEntry(reversal);
  }

  // ─── Consultas ───────────────────────────────────────────────────────────

  async list(userId: string, q: ListTransactionsQueryDto) {
    const limit = q.limit ?? 50;
    const where: Prisma.JournalEntryWhereInput = {
      userId,
      // Los reversos solo existen para cuadrar el ledger; la lista muestra el original anulado.
      type: q.type ?? { not: 'REVERSAL' },
      ...(q.includeVoided ? {} : { voidedAt: null }),
      ...(q.needsReview !== undefined && { needsReview: q.needsReview }),
      ...((q.from || q.to) && {
        date: {
          ...(q.from && { gte: new Date(q.from) }),
          ...(q.to && { lte: new Date(q.to) }),
        },
      }),
      ...((q.accountId || q.categoryId) && {
        postings: {
          some: {
            ...(q.accountId && {
              ledgerAccount: { financialAccountId: q.accountId },
            }),
            ...(q.categoryId && { categoryId: q.categoryId }),
          },
        },
      }),
    };
    const rows = await this.prisma.journalEntry.findMany({
      where,
      include: ENTRY_INCLUDE,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(q.cursor && { cursor: { id: q.cursor }, skip: 1 }),
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map(presentEntry),
      nextCursor: rows.length > limit ? page.at(-1)!.id : null,
    };
  }

  async get(userId: string, id: string) {
    const e = await this.prisma.journalEntry.findFirst({
      where: { id, userId },
      include: ENTRY_INCLUDE,
    });
    if (!e) throw new NotFoundException('Movimiento no encontrado.');
    return {
      ...presentEntry(e),
      installmentPlan: await this.installments.summaryForEntry(
        this.prisma,
        e.id,
      ),
    };
  }

  /**
   * Ingresos y gastos del ledger como líneas planas (una por categoría), para
   * dashboards y gráficos. Excluye transferencias entre cuentas propias, saldos
   * iniciales, ajustes de conciliación y movimientos anulados (con sus reversos).
   * Una comisión de transferencia sí aparece, porque es un gasto real.
   */
  async lines(userId: string, q: OptionalPeriodQueryDto) {
    const postings = await this.prisma.posting.findMany({
      where: {
        ledgerAccount: { userId, systemCode: { in: ['EXPENSES', 'INCOME'] } },
        entry: {
          voidedAt: null,
          type: { not: 'REVERSAL' },
          ...((q.from || q.to) && {
            date: {
              ...(q.from && { gte: new Date(q.from) }),
              ...(q.to && { lte: new Date(q.to) }),
            },
          }),
        },
      },
      include: {
        category: { select: { id: true, slug: true, name: true, color: true } },
        ledgerAccount: { select: { systemCode: true } },
        entry: {
          select: {
            id: true,
            type: true,
            date: true,
            description: true,
            merchant: true,
            needsReview: true,
            legacyGastoId: true,
            legacySueldoId: true,
            _count: { select: { postings: true } },
            postings: {
              where: { ledgerAccount: { financialAccountId: { not: null } } },
              select: {
                amount: true,
                ledgerAccount: {
                  select: {
                    financialAccount: { select: { id: true, name: true } },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [{ entry: { date: 'desc' } }, { id: 'asc' }],
      take: 20_000,
    });

    // "Gasto fijo" solo existe en el modelo legacy: se respeta para los migrados.
    const legacyIds = postings
      .map((p) => p.entry.legacyGastoId)
      .filter((id): id is string => !!id);
    const fixed = new Set(
      legacyIds.length
        ? (
            await this.prisma.gasto.findMany({
              where: { id: { in: legacyIds }, esExtraordinario: true },
              select: { id: true },
            })
          ).map((g) => g.id)
        : [],
    );

    return postings.map((p) => {
      const isIncome = p.ledgerAccount.systemCode === 'INCOME';
      // El gasto sale de la cuenta acreditada (−); el ingreso entra en la debitada (+).
      const account =
        p.entry.postings.find((ap) =>
          isIncome ? ap.amount.gt(0) : ap.amount.lt(0),
        )?.ledgerAccount.financialAccount ?? null;
      return {
        id: p.id,
        entryId: p.entry.id,
        entryType: p.entry.type,
        kind: isIncome ? ('INCOME' as const) : ('EXPENSE' as const),
        date: p.entry.date.toISOString(),
        description: p.description || p.entry.description,
        merchant: p.entry.merchant,
        amount: toApi(isIncome ? p.amount.negated() : p.amount),
        currency: p.currency,
        category: p.category,
        accountId: account?.id ?? null,
        accountName: account?.name ?? null,
        // Líneas de categoría del mismo asiento (una compra dividida tiene varias).
        splitCount: p.entry._count.postings - p.entry.postings.length,
        needsReview: p.entry.needsReview,
        fixed: !!p.entry.legacyGastoId && fixed.has(p.entry.legacyGastoId),
      };
    });
  }

  /**
   * Gasto de consumo por categoría. Lee solo la cuenta de sistema EXPENSES, así que
   * transferencias, saldos iniciales y ajustes de conciliación no aparecen.
   * Los reversos restan en el mismo período que el original.
   */
  async spendingByCategory(userId: string, q: PeriodQueryDto) {
    const rows = await this.prisma.posting.groupBy({
      by: ['categoryId', 'currency'],
      where: {
        ledgerAccount: { userId, systemCode: 'EXPENSES' },
        entry: { date: { gte: new Date(q.from), lte: new Date(q.to) } },
      },
      _sum: { amount: true },
    });
    const cats = await this.prisma.category.findMany({
      where: {
        userId,
        id: { in: rows.map((r) => r.categoryId!).filter(Boolean) },
      },
      select: { id: true, name: true, slug: true, color: true, icon: true },
    });
    const byId = new Map(cats.map((c) => [c.id, c]));
    return rows
      .filter((r) => !(r._sum.amount ?? new Decimal(0)).isZero())
      .map((r) => ({
        category: byId.get(r.categoryId!) ?? null,
        currency: r.currency,
        total: toApi(r._sum.amount),
      }))
      .sort((a, b) => Number(b.total) - Number(a.total));
  }

  // ─── Categorías ──────────────────────────────────────────────────────────

  async categories(userId: string, kind?: 'EXPENSE' | 'INCOME') {
    await this.ledger.transaction((tx) =>
      this.ledger.ensureUserSetup(tx, userId),
    );
    return this.prisma.category.findMany({
      where: { userId, archivedAt: null, ...(kind && { kind }) },
      select: {
        id: true,
        kind: true,
        slug: true,
        name: true,
        color: true,
        icon: true,
        parentId: true,
        isSystem: true,
      },
      orderBy: [{ kind: 'asc' }, { name: 'asc' }],
    });
  }

  async createCategory(userId: string, dto: CreateCategoryDto) {
    return this.ledger.transaction(async (tx) => {
      if (dto.parentId) {
        const parent = await tx.category.findFirst({
          where: { id: dto.parentId, userId, kind: dto.kind, parentId: null },
        });
        if (!parent) {
          throw new BadRequestException(
            'La categoría padre no existe o ya es una subcategoría.',
          );
        }
      }
      const dup = await tx.category.findFirst({
        where: {
          userId,
          kind: dto.kind,
          parentId: dto.parentId ?? null,
          name: { equals: dto.name.trim(), mode: 'insensitive' },
          archivedAt: null,
        },
      });
      if (dup)
        throw new ConflictException('Ya existe una categoría con ese nombre.');
      const cat = await tx.category.create({
        data: {
          userId,
          kind: dto.kind,
          name: dto.name.trim(),
          parentId: dto.parentId,
          color: dto.color,
          icon: dto.icon,
        },
      });
      await this.audit.record(
        tx,
        userId,
        'CATEGORY_CREATED',
        'Category',
        cat.id,
        null,
        cat,
      );
      return cat;
    });
  }

  // ─── Plantillas de compras frecuentes ────────────────────────────────────

  async templates(userId: string) {
    return this.prisma.purchaseTemplate.findMany({
      where: { userId },
      orderBy: { name: 'asc' },
    });
  }

  async createTemplate(userId: string, dto: CreateTemplateDto) {
    return this.ledger.transaction(async (tx) => {
      if (dto.accountId)
        await this.ledger.getOwnedAccount(tx, userId, dto.accountId);
      const catIds = [...new Set(dto.lines.map((l) => l.categoryId))];
      const n = await tx.category.count({
        where: { id: { in: catIds }, userId, kind: 'EXPENSE' },
      });
      if (n !== catIds.length)
        throw new NotFoundException('Categoría de gasto no encontrada.');
      try {
        const t = await tx.purchaseTemplate.create({
          data: {
            userId,
            name: dto.name.trim(),
            merchant: dto.merchant,
            financialAccountId: dto.accountId,
            lines: dto.lines as unknown as Prisma.InputJsonValue,
          },
        });
        await this.audit.record(
          tx,
          userId,
          'TEMPLATE_CREATED',
          'PurchaseTemplate',
          t.id,
          null,
          t,
        );
        return t;
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new ConflictException(
            'Ya existe una plantilla con ese nombre.',
          );
        }
        throw err;
      }
    });
  }

  async deleteTemplate(userId: string, id: string) {
    return this.ledger.transaction(async (tx) => {
      const t = await tx.purchaseTemplate.findFirst({ where: { id, userId } });
      if (!t) throw new NotFoundException('Plantilla no encontrada.');
      await tx.purchaseTemplate.delete({ where: { id } });
      await this.audit.record(
        tx,
        userId,
        'TEMPLATE_DELETED',
        'PurchaseTemplate',
        id,
        t,
        null,
      );
      return { deleted: true };
    });
  }

  /** Expuesto para el puente legacy. */
  async postInTx(tx: Tx, input: EntryInput): Promise<EntryWithPostings> {
    return this.ledger.postEntry(tx, input);
  }
}
