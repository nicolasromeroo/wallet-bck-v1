import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from 'src/audit/audit.service';
import { ENTRY_INCLUDE, LedgerService } from 'src/ledger/ledger.service';
import { Decimal, ZERO, money, sum, toApi } from 'src/ledger/money';
import { presentBalance, presentEntry } from 'src/ledger/presenters';
import { FEES } from 'src/ledger/default-categories';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  CreateAccountDto,
  MovementsQueryDto,
  TransferDto,
  UpdateAccountDto,
} from './dto/accounts.dto';

type AccountRow = Prisma.FinancialAccountGetPayload<{
  include: { ledgerAccount: true };
}>;

@Injectable()
export class AccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  private present(acc: AccountRow, raw: Decimal) {
    const kind = acc.ledgerAccount!.kind as 'ASSET' | 'LIABILITY';
    return {
      id: acc.id,
      name: acc.name,
      type: acc.type,
      kind,
      currency: acc.currency,
      institution: acc.institution,
      color: acc.color,
      icon: acc.icon,
      isActive: acc.isActive,
      openingBalance: toApi(acc.openingBalance),
      creditLimit: acc.creditLimit ? toApi(acc.creditLimit) : null,
      closingDay: acc.closingDay,
      dueDay: acc.dueDay,
      createdAt: acc.createdAt.toISOString(),
      ...presentBalance(kind, raw),
    };
  }

  async list(userId: string, includeInactive = false) {
    const accounts = await this.prisma.financialAccount.findMany({
      where: { userId, ...(includeInactive ? {} : { isActive: true }) },
      include: { ledgerAccount: true },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
    });
    const ids = accounts.map((a) => a.ledgerAccount!.id);
    const [balances, counts] = await Promise.all([
      this.ledger.balances(this.prisma, ids),
      this.movementCounts(ids),
    ]);
    return accounts.map((a) => ({
      ...this.present(a, balances.get(a.ledgerAccount!.id)!),
      movements: counts.get(a.ledgerAccount!.id) ?? 0,
    }));
  }

  async get(userId: string, id: string) {
    const acc = await this.ledger.getOwnedAccount(this.prisma, userId, id);
    return this.present(
      acc,
      await this.ledger.balance(this.prisma, acc.ledgerAccount.id),
    );
  }

  /**
   * Patrimonio por moneda: activos − pasivos. Incluye cuentas inactivas con saldo,
   * porque el dinero sigue existiendo aunque la cuenta esté oculta.
   */
  async summary(userId: string) {
    const accounts = await this.prisma.financialAccount.findMany({
      where: { userId },
      include: { ledgerAccount: true },
    });
    const balances = await this.ledger.balances(
      this.prisma,
      accounts.map((a) => a.ledgerAccount!.id),
    );
    const byCurrency = new Map<
      string,
      { assets: Decimal; liabilities: Decimal; byType: Map<string, Decimal> }
    >();
    for (const a of accounts) {
      const b = balances.get(a.ledgerAccount!.id)!;
      const cur = byCurrency.get(a.currency) ?? {
        assets: ZERO,
        liabilities: ZERO,
        byType: new Map<string, Decimal>(),
      };
      if (a.ledgerAccount!.kind === 'ASSET') cur.assets = cur.assets.plus(b);
      else cur.liabilities = cur.liabilities.plus(b.negated());
      cur.byType.set(a.type, (cur.byType.get(a.type) ?? ZERO).plus(b));
      byCurrency.set(a.currency, cur);
    }
    return [...byCurrency.entries()].map(([currency, v]) => ({
      currency,
      assets: toApi(v.assets),
      liabilities: toApi(v.liabilities),
      netWorth: toApi(v.assets.minus(v.liabilities)),
      byType: Object.fromEntries([...v.byType].map(([t, b]) => [t, toApi(b)])),
    }));
  }

  async create(userId: string, dto: CreateAccountDto) {
    const currency = dto.currency ?? 'ARS';
    const isLiability = dto.type === 'CREDIT_CARD';
    const opening = money(dto.openingBalance ?? '0');
    const openingDate = dto.openingDate
      ? new Date(dto.openingDate)
      : new Date();

    try {
      return await this.ledger.transaction(async (tx) => {
        await this.ledger.ensureUserSetup(tx, userId, currency);
        const acc = await tx.financialAccount.create({
          data: {
            userId,
            name: dto.name.trim(),
            type: dto.type,
            currency,
            institution: dto.institution,
            color: dto.color,
            icon: dto.icon,
            openingBalance: opening,
            creditLimit: dto.creditLimit ? money(dto.creditLimit) : null,
            closingDay: isLiability ? (dto.closingDay ?? null) : null,
            dueDay: isLiability ? (dto.dueDay ?? null) : null,
            ledgerAccount: {
              create: {
                userId,
                currency,
                kind: isLiability ? 'LIABILITY' : 'ASSET',
              },
            },
          },
          include: { ledgerAccount: true },
        });

        if (!opening.isZero()) {
          const equityId = await this.ledger.systemAccountId(
            tx,
            userId,
            'OPENING_BALANCE',
            currency,
          );
          // Activo: el saldo es un débito. Tarjeta: la deuda es un crédito.
          const signed = isLiability ? opening.negated() : opening;
          await this.ledger.postEntry(tx, {
            userId,
            type: 'OPENING_BALANCE',
            date: openingDate,
            description: `Saldo inicial · ${acc.name}`,
            postings: [
              {
                ledgerAccountId: acc.ledgerAccount!.id,
                amount: signed,
                currency,
              },
              { ledgerAccountId: equityId, amount: signed.negated(), currency },
            ],
          });
        }
        await this.audit.record(
          tx,
          userId,
          'ACCOUNT_CREATED',
          'FinancialAccount',
          acc.id,
          null,
          {
            ...acc,
            openingBalance: opening,
          },
        );
        const balance = await this.ledger.balance(tx, acc.ledgerAccount!.id);
        return this.present(acc, balance);
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          `Ya tenés una cuenta llamada "${dto.name}".`,
        );
      }
      throw err;
    }
  }

  /** Movimientos por cuenta, sin contar el saldo inicial. */
  private async movementCounts(ledgerAccountIds: string[]) {
    if (ledgerAccountIds.length === 0) return new Map<string, number>();
    const rows = await this.prisma.posting.groupBy({
      by: ['ledgerAccountId'],
      where: {
        ledgerAccountId: { in: ledgerAccountIds },
        entry: { type: { not: 'OPENING_BALANCE' } },
      },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.ledgerAccountId, r._count._all]));
  }

  async update(userId: string, id: string, dto: UpdateAccountDto) {
    try {
      return await this.doUpdate(userId, id, dto);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          `Ya tenés una cuenta llamada "${dto.name?.trim()}".`,
        );
      }
      throw err;
    }
  }

  private async doUpdate(userId: string, id: string, dto: UpdateAccountDto) {
    return this.ledger.transaction(async (tx) => {
      const before = await this.ledger.getOwnedAccount(tx, userId, id);
      // Archivar una cuenta con plata la haría "desaparecer" de la vista: se exige saldo 0.
      if (dto.isActive === false && before.isActive) {
        await this.ledger.lockLedgerAccounts(tx, [before.ledgerAccount.id]);
        const balance = await this.ledger.balance(tx, before.ledgerAccount.id);
        if (!balance.isZero()) {
          throw new ConflictException({
            code: 'BALANCE_NOT_ZERO',
            message: `La cuenta tiene saldo (${toApi(balance)}). Transferilo a otra cuenta antes de archivarla.`,
          });
        }
      }
      const after = await tx.financialAccount.update({
        where: { id: before.id },
        data: {
          name: dto.name?.trim(),
          institution: dto.institution,
          color: dto.color,
          icon: dto.icon,
          isActive: dto.isActive,
          creditLimit:
            dto.creditLimit !== undefined ? money(dto.creditLimit) : undefined,
          ...(before.type === 'CREDIT_CARD' && {
            closingDay: dto.closingDay,
            dueDay: dto.dueDay,
          }),
        },
        include: { ledgerAccount: true },
      });
      await this.audit.record(
        tx,
        userId,
        'ACCOUNT_UPDATED',
        'FinancialAccount',
        id,
        before,
        after,
      );
      return this.present(
        after,
        await this.ledger.balance(tx, after.ledgerAccount!.id),
      );
    });
  }

  /**
   * Elimina una cuenta SOLO si no tiene movimientos (fuera del saldo inicial): es el
   * caso de una cuenta creada por error. Con movimientos, borrarla rompería el
   * historial y los reportes: en ese caso se archiva (PATCH isActive=false).
   */
  async remove(userId: string, id: string) {
    return this.ledger.transaction(async (tx) => {
      const acc = await this.ledger.getOwnedAccount(tx, userId, id);
      await this.ledger.lockLedgerAccounts(tx, [acc.ledgerAccount.id]);
      const movements = await tx.journalEntry.count({
        where: {
          userId,
          type: { not: 'OPENING_BALANCE' },
          postings: { some: { ledgerAccountId: acc.ledgerAccount.id } },
        },
      });
      if (movements > 0) {
        throw new ConflictException({
          code: 'HAS_MOVEMENTS',
          movements,
          message: `La cuenta tiene ${movements} movimiento${movements > 1 ? 's' : ''}. Para no perder el historial, archivala en lugar de eliminarla.`,
        });
      }
      // Solo quedan asientos de saldo inicial (cuenta + patrimonio, incluida deuda en
      // cuotas cargada como preexistente): se borran con sus postings y planes.
      await tx.installmentPlan.deleteMany({
        where: { userId, financialAccountId: acc.id },
      });
      await tx.journalEntry.deleteMany({
        where: {
          userId,
          postings: { some: { ledgerAccountId: acc.ledgerAccount.id } },
        },
      });
      await tx.reconciliation.deleteMany({
        where: { userId, financialAccountId: acc.id },
      });
      await tx.ledgerAccount.delete({ where: { id: acc.ledgerAccount.id } });
      await tx.financialAccount.delete({ where: { id: acc.id } });
      await this.audit.record(
        tx,
        userId,
        'ACCOUNT_DELETED',
        'FinancialAccount',
        acc.id,
        acc,
        null,
      );
      return { deleted: true };
    });
  }

  /** Movimientos de una cuenta, más recientes primero, con saldo posterior a cada uno. */
  async movements(userId: string, id: string, q: MovementsQueryDto) {
    const acc = await this.ledger.getOwnedAccount(this.prisma, userId, id);
    const limit = q.limit ?? 50;
    const before = q.before ? new Date(q.before) : undefined;

    const postings = await this.prisma.posting.findMany({
      where: {
        ledgerAccountId: acc.ledgerAccount.id,
        ...(before && { entry: { date: { lt: before } } }),
      },
      include: { entry: { include: ENTRY_INCLUDE } },
      orderBy: [
        { entry: { date: 'desc' } },
        { entry: { createdAt: 'desc' } },
        { id: 'desc' },
      ],
      take: limit,
    });

    // Saldo posterior: saldo al final de la página y se va restando hacia atrás.
    let running = await this.ledger.balance(
      this.prisma,
      acc.ledgerAccount.id,
      before ? new Date(before.getTime() - 1) : undefined,
    );
    const items = postings.map((p) => {
      const item = {
        amount: toApi(p.amount),
        balanceAfter: toApi(running),
        entry: presentEntry(p.entry),
      };
      running = running.minus(p.amount);
      return item;
    });
    return {
      items,
      nextBefore:
        postings.length === limit
          ? postings.at(-1)!.entry.date.toISOString()
          : null,
    };
  }

  /**
   * Transferencia interna: mueve dinero entre cuentas propias. No es ingreso ni gasto.
   * Si hay comisión, se registra como gasto en "Comisiones" dentro del mismo asiento.
   * También sirve para pagar una tarjeta (banco → tarjeta reduce la deuda).
   */
  async transfer(userId: string, dto: TransferDto, idempotencyKey?: string) {
    if (dto.fromAccountId === dto.toAccountId) {
      throw new BadRequestException(
        'Origen y destino deben ser cuentas distintas.',
      );
    }
    const amount = money(dto.amount);
    const fee = money(dto.fee ?? '0');
    if (amount.lte(0))
      throw new BadRequestException('El importe debe ser mayor a 0.');

    const { entry, replayed } = await this.ledger.idempotent(
      userId,
      idempotencyKey,
      () =>
        this.ledger.transaction(async (tx) => {
          const from = await this.ledger.getOwnedAccount(
            tx,
            userId,
            dto.fromAccountId,
          );
          const to = await this.ledger.getOwnedAccount(
            tx,
            userId,
            dto.toAccountId,
          );
          if (!from.isActive || !to.isActive) {
            throw new BadRequestException(
              'No se puede transferir desde/hacia una cuenta inactiva.',
            );
          }
          const currency = from.currency;
          const exchange = from.currency !== to.currency;
          const toAmount = exchange ? money(dto.toAmount ?? '0') : amount;
          if (exchange && toAmount.lte(0)) {
            throw new BadRequestException(
              `Las cuentas tienen monedas distintas (${from.currency} → ${to.currency}): indicá cuánto entra en ${to.name}.`,
            );
          }
          const postings: {
            ledgerAccountId: string;
            amount: Decimal;
            currency: string;
            categoryId?: string;
          }[] = [
            {
              ledgerAccountId: from.ledgerAccount.id,
              amount: amount.plus(fee).negated(),
              currency,
            },
          ];
          if (exchange) {
            // Cambio de moneda: cada moneda balancea contra la cuenta de sistema FX_EXCHANGE.
            postings.push(
              {
                ledgerAccountId: await this.ledger.systemAccountId(
                  tx,
                  userId,
                  'FX_EXCHANGE',
                  from.currency,
                ),
                amount,
                currency: from.currency,
              },
              {
                ledgerAccountId: await this.ledger.systemAccountId(
                  tx,
                  userId,
                  'FX_EXCHANGE',
                  to.currency,
                ),
                amount: toAmount.negated(),
                currency: to.currency,
              },
              {
                ledgerAccountId: to.ledgerAccount.id,
                amount: toAmount,
                currency: to.currency,
              },
            );
          } else {
            postings.push({
              ledgerAccountId: to.ledgerAccount.id,
              amount,
              currency,
            });
          }
          if (fee.gt(0)) {
            postings.push({
              ledgerAccountId: await this.ledger.systemAccountId(
                tx,
                userId,
                'EXPENSES',
                currency,
              ),
              amount: fee,
              currency,
              categoryId: await this.ledger.categoryBySlug(
                tx,
                userId,
                'EXPENSE',
                FEES,
              ),
            });
          }
          const entry = await this.ledger.postEntry(tx, {
            userId,
            type: 'TRANSFER',
            date: dto.date ? new Date(dto.date) : new Date(),
            description:
              dto.description?.trim() ||
              (exchange
                ? `Cambio ${from.currency} → ${to.currency} · ${from.name} → ${to.name}`
                : `Transferencia ${from.name} → ${to.name}`),
            idempotencyKey,
            postings,
          });
          await this.audit.record(
            tx,
            userId,
            'ENTRY_CREATED',
            'JournalEntry',
            entry.id,
            null,
            {
              type: 'TRANSFER',
              from: from.id,
              to: to.id,
              amount,
              fee,
              ...(exchange && {
                toAmount,
                rate: toAmount.div(amount).toFixed(4),
              }),
            },
          );
          return entry;
        }),
    );
    return { ...presentEntry(entry), replayed };
  }

  /** Utilidad para tests y reportes: Σ de todas las cuentas financieras por moneda. */
  async netWorthRaw(userId: string, currency = 'ARS'): Promise<Decimal> {
    const las = await this.prisma.ledgerAccount.findMany({
      where: { userId, currency, financialAccountId: { not: null } },
      select: { id: true },
    });
    const b = await this.ledger.balances(
      this.prisma,
      las.map((l) => l.id),
    );
    return sum([...b.values()]);
  }
}
