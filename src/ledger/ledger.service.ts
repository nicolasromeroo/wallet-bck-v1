import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  CategoryKind,
  EntryType,
  LedgerAccountKind,
  Prisma,
  SystemLedgerCode,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { DEFAULT_CATEGORIES } from './default-categories';
import { Decimal, ZERO, sum } from './money';

export type Tx = Prisma.TransactionClient;

export interface PostingInput {
  ledgerAccountId: string;
  amount: Decimal;
  currency: string;
  categoryId?: string | null;
  description?: string | null;
  quantity?: Decimal | null;
  tags?: string[];
}

export interface EntryInput {
  userId: string;
  type: EntryType;
  date: Date;
  description: string;
  merchant?: string | null;
  notes?: string | null;
  needsReview?: boolean;
  idempotencyKey?: string | null;
  supersedesId?: string | null;
  reversesId?: string | null;
  reconciliationId?: string | null;
  legacyGastoId?: string | null;
  legacySueldoId?: string | null;
  postings: PostingInput[];
}

export const ENTRY_INCLUDE = {
  postings: {
    include: {
      category: {
        select: { id: true, name: true, slug: true, color: true, icon: true },
      },
      ledgerAccount: {
        select: {
          id: true,
          kind: true,
          systemCode: true,
          financialAccountId: true,
        },
      },
    },
  },
} satisfies Prisma.JournalEntryInclude;

export type EntryWithPostings = Prisma.JournalEntryGetPayload<{
  include: typeof ENTRY_INCLUDE;
}>;

const SYSTEM_KINDS: Record<SystemLedgerCode, LedgerAccountKind> = {
  EXPENSES: 'EXPENSE',
  INCOME: 'INCOME',
  OPENING_BALANCE: 'EQUITY',
  RECONCILIATION: 'EQUITY',
  FX_EXCHANGE: 'EQUITY',
};

/** Reintentos ante deadlock / conflicto de serialización (P2034). */
const TX_RETRIES = 3;

/**
 * Núcleo contable. Todas las escrituras de dinero pasan por acá.
 * Garantías:
 * - Cada asiento suma 0 por moneda (validado acá y por trigger en la base).
 * - Las cuentas y categorías usadas pertenecen al usuario (aislamiento).
 * - Las cuentas afectadas se bloquean (FOR UPDATE) en orden estable.
 * - Los postings son inmutables; las correcciones son asientos de reverso.
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Ejecuta `fn` en una transacción, reintentando ante deadlocks. */
  async transaction<T>(
    fn: (tx: Tx) => Promise<T>,
    opts: { timeoutMs?: number } = {},
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(fn, {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: opts.timeoutMs ?? 15_000,
          maxWait: 10_000,
        });
      } catch (err) {
        const retryable =
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2034';
        if (!retryable || attempt >= TX_RETRIES) throw err;
        this.logger.warn(`Reintentando transacción (intento ${attempt + 1})`);
      }
    }
  }

  /** Crea (si faltan) las cuentas de sistema y las categorías por defecto del usuario. */
  async ensureUserSetup(
    tx: Tx,
    userId: string,
    currency = 'ARS',
  ): Promise<void> {
    await tx.ledgerAccount.createMany({
      data: (Object.keys(SYSTEM_KINDS) as SystemLedgerCode[]).map((code) => ({
        userId,
        currency,
        systemCode: code,
        kind: SYSTEM_KINDS[code],
      })),
      skipDuplicates: true,
    });
    await tx.category.createMany({
      data: DEFAULT_CATEGORIES.map((c) => ({ ...c, userId, isSystem: true })),
      skipDuplicates: true,
    });
  }

  async systemAccountId(
    tx: Tx,
    userId: string,
    code: SystemLedgerCode,
    currency: string,
  ): Promise<string> {
    await this.ensureUserSetup(tx, userId, currency);
    const acc = await tx.ledgerAccount.findUniqueOrThrow({
      where: {
        userId_systemCode_currency: { userId, systemCode: code, currency },
      },
      select: { id: true },
    });
    return acc.id;
  }

  async categoryBySlug(
    tx: Tx,
    userId: string,
    kind: CategoryKind,
    slug: string,
  ): Promise<string> {
    await this.ensureUserSetup(tx, userId);
    const cat = await tx.category.findUniqueOrThrow({
      where: { userId_kind_slug: { userId, kind, slug } },
      select: { id: true },
    });
    return cat.id;
  }

  /**
   * Devuelve la cuenta financiera del usuario con su ledger account, o 404.
   * El 404 es idéntico para "no existe" y "es de otro usuario".
   */
  async getOwnedAccount(
    client: Tx | PrismaService,
    userId: string,
    financialAccountId: string,
  ) {
    const acc = await client.financialAccount.findFirst({
      where: { id: financialAccountId, userId },
      include: { ledgerAccount: true },
    });
    if (!acc || !acc.ledgerAccount)
      throw new NotFoundException('Cuenta no encontrada.');
    return acc as typeof acc & {
      ledgerAccount: NonNullable<typeof acc.ledgerAccount>;
    };
  }

  /** Bloquea filas de LedgerAccount en orden de id para evitar deadlocks. */
  async lockLedgerAccounts(tx: Tx, ids: string[]): Promise<void> {
    const unique = [...new Set(ids)].sort();
    if (unique.length === 0) return;
    await tx.$queryRaw`SELECT "id" FROM "LedgerAccount" WHERE "id" IN (${Prisma.join(
      unique,
    )}) ORDER BY "id" FOR UPDATE`;
  }

  /** Crea un asiento balanceado. Debe llamarse dentro de `transaction()`. */
  async postEntry(tx: Tx, input: EntryInput): Promise<EntryWithPostings> {
    if (input.postings.length < 2) {
      throw new BadRequestException(
        'Un asiento necesita al menos dos movimientos.',
      );
    }
    const byCurrency = new Map<string, Decimal>();
    for (const p of input.postings) {
      if (p.amount.isZero())
        throw new BadRequestException('Un movimiento no puede valer 0.');
      byCurrency.set(
        p.currency,
        (byCurrency.get(p.currency) ?? ZERO).plus(p.amount),
      );
    }
    for (const [cur, total] of byCurrency) {
      if (!total.isZero()) {
        // Error de programación, no del usuario: nunca debería llegar acá.
        throw new Error(`Asiento desbalanceado en ${cur}: ${total.toFixed()}`);
      }
    }

    const ledgerIds = [
      ...new Set(input.postings.map((p) => p.ledgerAccountId)),
    ];
    const owned = await tx.ledgerAccount.findMany({
      where: { id: { in: ledgerIds }, userId: input.userId },
      select: { id: true, financialAccount: { select: { isActive: true } } },
    });
    if (owned.length !== ledgerIds.length) {
      throw new NotFoundException('Cuenta no encontrada.');
    }

    const categoryIds = [
      ...new Set(
        input.postings.map((p) => p.categoryId).filter((c): c is string => !!c),
      ),
    ];
    if (categoryIds.length > 0) {
      const cats = await tx.category.count({
        where: { id: { in: categoryIds }, userId: input.userId },
      });
      if (cats !== categoryIds.length)
        throw new NotFoundException('Categoría no encontrada.');
    }

    await this.lockLedgerAccounts(tx, ledgerIds);

    return tx.journalEntry.create({
      data: {
        userId: input.userId,
        type: input.type,
        date: input.date,
        description: input.description,
        merchant: input.merchant ?? null,
        notes: input.notes ?? null,
        needsReview: input.needsReview ?? false,
        idempotencyKey: input.idempotencyKey ?? null,
        supersedesId: input.supersedesId ?? null,
        reversesId: input.reversesId ?? null,
        reconciliationId: input.reconciliationId ?? null,
        legacyGastoId: input.legacyGastoId ?? null,
        legacySueldoId: input.legacySueldoId ?? null,
        postings: {
          create: input.postings.map((p) => ({
            ledgerAccountId: p.ledgerAccountId,
            amount: p.amount,
            currency: p.currency,
            categoryId: p.categoryId ?? null,
            description: p.description ?? null,
            quantity: p.quantity ?? null,
            tags: p.tags ?? [],
          })),
        },
      },
      include: ENTRY_INCLUDE,
    });
  }

  /**
   * Anula un asiento creando su contrapartida exacta con la misma fecha económica
   * (así los reportes del período original quedan corregidos) y lo marca como anulado.
   */
  async reverseEntry(
    tx: Tx,
    userId: string,
    entryId: string,
    reason = 'Eliminado',
  ): Promise<EntryWithPostings> {
    const original = await tx.journalEntry.findFirst({
      where: { id: entryId, userId },
      include: { postings: true },
    });
    if (!original) throw new NotFoundException('Movimiento no encontrado.');
    if (original.type === 'REVERSAL') {
      throw new BadRequestException(
        'Este movimiento ya es una corrección y no se puede deshacer.',
      );
    }

    // Marca atómica: si dos requests intentan anular a la vez, solo una gana.
    const marked = await tx.journalEntry.updateMany({
      where: { id: entryId, userId, voidedAt: null },
      data: { voidedAt: new Date() },
    });
    if (marked.count === 0)
      throw new ConflictException('El movimiento ya fue anulado.');

    return this.postEntry(tx, {
      userId,
      type: 'REVERSAL',
      date: original.date,
      description: `${reason}: ${original.description}`,
      reversesId: original.id,
      postings: original.postings.map((p) => ({
        ledgerAccountId: p.ledgerAccountId,
        amount: p.amount.negated(),
        currency: p.currency,
        categoryId: p.categoryId,
        description: p.description,
        quantity: p.quantity,
        tags: p.tags,
      })),
    });
  }

  /** Saldo (Σ amount) por ledger account. `asOf` filtra por fecha económica inclusive. */
  async balances(
    client: Tx | PrismaService,
    ledgerAccountIds: string[],
    asOf?: Date,
  ): Promise<Map<string, Decimal>> {
    const out = new Map<string, Decimal>(
      ledgerAccountIds.map((id) => [id, ZERO]),
    );
    if (ledgerAccountIds.length === 0) return out;
    const rows = await client.posting.groupBy({
      by: ['ledgerAccountId'],
      where: {
        ledgerAccountId: { in: ledgerAccountIds },
        ...(asOf && { entry: { date: { lte: asOf } } }),
      },
      _sum: { amount: true },
    });
    for (const r of rows) out.set(r.ledgerAccountId, r._sum.amount ?? ZERO);
    return out;
  }

  async balance(
    client: Tx | PrismaService,
    ledgerAccountId: string,
    asOf?: Date,
  ) {
    return (await this.balances(client, [ledgerAccountId], asOf)).get(
      ledgerAccountId,
    )!;
  }

  /**
   * Idempotencia: si ya existe un asiento con esta clave para el usuario, lo devuelve
   * sin ejecutar `create`. Cubre también la carrera entre dos requests simultáneas.
   */
  async idempotent(
    userId: string,
    key: string | undefined,
    create: () => Promise<EntryWithPostings>,
  ): Promise<{ entry: EntryWithPostings; replayed: boolean }> {
    const find = () =>
      key
        ? this.prisma.journalEntry.findUnique({
            where: { userId_idempotencyKey: { userId, idempotencyKey: key } },
            include: ENTRY_INCLUDE,
          })
        : Promise.resolve(null);

    const existing = await find();
    if (existing) return { entry: existing, replayed: true };
    try {
      return { entry: await create(), replayed: false };
    } catch (err) {
      if (
        key &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const winner = await find();
        if (winner) return { entry: winner, replayed: true };
      }
      throw err;
    }
  }

  static total(values: Decimal[]) {
    return sum(values);
  }
}
