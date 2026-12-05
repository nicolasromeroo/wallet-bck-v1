import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Installment, InstallmentPlan, Prisma } from '@prisma/client';
import { AuditService } from 'src/audit/audit.service';
import { LedgerService } from 'src/ledger/ledger.service';
import { Decimal, ZERO, money, sum, toApi } from 'src/ledger/money';
import { PrismaService } from 'src/prisma/prisma.service';
import { APP_TZ, ReportsService } from 'src/reports/reports.service';
import { CreateExistingPlanDto, PayStatementDto } from './dto/cards.dto';
import {
  DEFAULT_DUE_DAY,
  addMonths,
  buildSchedule,
  dueDate,
  impliedRate,
  isMonth,
  localParts,
} from './installments.math';
import { InstallmentsService } from './installments.service';

type PlanWithInstallments = InstallmentPlan & { installments: Installment[] };

const MONTHS_ES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];
const monthLabel = (m: string) =>
  `${MONTHS_ES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

/**
 * Tarjetas de crédito: resúmenes estimados, planes de cuotas, pago del resumen y
 * compromisos futuros ("cuánto puedo gastar"). Todo determinístico: la IA puede
 * leer estos números, nunca calcularlos.
 */
@Injectable()
export class CardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly reports: ReportsService,
    private readonly installments: InstallmentsService,
  ) {}

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private async ownedCard(
    client: Prisma.TransactionClient | PrismaService,
    userId: string,
    id: string,
  ) {
    const acc = await this.ledger.getOwnedAccount(client, userId, id);
    if (acc.type !== 'CREDIT_CARD')
      throw new BadRequestException('La cuenta no es una tarjeta de crédito.');
    return acc;
  }

  /**
   * Mes del próximo vencimiento: si todavía no pasó el día de vencimiento de este
   * mes, es este mes; si ya pasó, el siguiente.
   */
  private baseDueMonth(dueDay: number | null, now = new Date()) {
    const t = localParts(now, APP_TZ);
    return t.day <= (dueDay ?? DEFAULT_DUE_DAY) ? t.ym : addMonths(t.ym, 1);
  }

  private daysUntil(isoDay: string, now = new Date()) {
    const t = localParts(now, APP_TZ);
    const today = Date.UTC(t.year, t.month - 1, t.day);
    const [y, m, d] = isoDay.split('-').map(Number);
    return Math.round((Date.UTC(y, m - 1, d) - today) / 86_400_000);
  }

  private presentPlan(p: PlanWithInstallments, now = new Date()) {
    const sorted = [...p.installments].sort((a, b) => a.number - b.number);
    const unpaid = sorted.filter((i) => !i.paidAt);
    const rate = impliedRate(
      p.principal,
      sorted.map((i) => i.amount),
    );
    const cm = localParts(now, APP_TZ).ym;
    return {
      id: p.id,
      accountId: p.financialAccountId,
      origin: p.origin,
      entryId: p.entryId,
      description: p.description,
      merchant: p.merchant,
      purchaseDate: p.purchaseDate.toISOString(),
      currency: p.currency,
      principal: toApi(p.principal),
      totalAmount: toApi(p.totalAmount),
      interest: toApi(p.totalAmount.minus(p.principal)),
      installmentsCount: p.installmentsCount,
      installmentAmount: toApi(sorted.at(-1)?.amount),
      paidCount: sorted.length - unpaid.length,
      remainingAmount: toApi(sum(unpaid.map((i) => i.amount))),
      nextInstallment: unpaid[0]
        ? {
            number: unpaid[0].number,
            dueMonth: unpaid[0].dueMonth,
            amount: toApi(unpaid[0].amount),
            overdue: unpaid[0].dueMonth < cm,
          }
        : null,
      firstDueMonth: p.firstDueMonth,
      lastDueMonth: sorted.at(-1)?.dueMonth ?? p.firstDueMonth,
      status: p.status,
      /** Tasa implícita (aprox. CFT): null si es sin interés. */
      rate: rate && {
        monthlyPct: Math.round(rate.monthly * 10000) / 100,
        annualEffectivePct: Math.round(rate.annualEffective * 10000) / 100,
      },
    };
  }

  // ─── Consultas ───────────────────────────────────────────────────────────

  /** Panorama de todas las tarjetas: próximo vencimiento, atrasos y cuotas a futuro. */
  async overview(userId: string) {
    const cards = await this.prisma.financialAccount.findMany({
      where: { userId, type: 'CREDIT_CARD', isActive: true },
      include: { ledgerAccount: true },
      orderBy: { createdAt: 'asc' },
    });
    if (cards.length === 0) return [];
    const [balances, pending, activePlans] = await Promise.all([
      this.ledger.balances(
        this.prisma,
        cards.map((c) => c.ledgerAccount!.id),
      ),
      this.prisma.installment.findMany({
        where: {
          paidAt: null,
          plan: {
            userId,
            status: 'ACTIVE',
            financialAccountId: { in: cards.map((c) => c.id) },
          },
        },
        select: {
          dueMonth: true,
          amount: true,
          plan: { select: { financialAccountId: true } },
        },
      }),
      this.prisma.installmentPlan.groupBy({
        by: ['financialAccountId'],
        where: {
          userId,
          status: 'ACTIVE',
          installmentsCount: { gt: 1 },
          financialAccountId: { in: cards.map((c) => c.id) },
        },
        _count: { _all: true },
      }),
    ]);
    const plansByCard = new Map(
      activePlans.map((r) => [r.financialAccountId, r._count._all]),
    );

    return cards.map((c) => {
      const mine = pending.filter((i) => i.plan.financialAccountId === c.id);
      const base = this.baseDueMonth(c.dueDay);
      const byMonth = new Map<string, Decimal>();
      for (const i of mine)
        byMonth.set(
          i.dueMonth,
          (byMonth.get(i.dueMonth) ?? ZERO).plus(i.amount),
        );
      const overdue = [...byMonth.entries()]
        .filter(([m]) => m < base)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, amount]) => ({ month, amount: toApi(amount) }));
      const next = byMonth.get(base) ?? ZERO;
      const debt = balances.get(c.ledgerAccount!.id)!.negated();
      const nextDueDate = dueDate(base, c.dueDay);
      return {
        accountId: c.id,
        name: c.name,
        color: c.color,
        currency: c.currency,
        closingDay: c.closingDay,
        dueDay: c.dueDay,
        configured: c.closingDay !== null && c.dueDay !== null,
        creditLimit: c.creditLimit ? toApi(c.creditLimit) : null,
        debt: toApi(debt),
        /** % del límite usado (deuda total, incluye cuotas a vencer). */
        utilizationPct:
          c.creditLimit && c.creditLimit.gt(0)
            ? Math.round(debt.div(c.creditLimit).times(1000).toNumber()) / 10
            : null,
        nextStatement: {
          month: base,
          label: monthLabel(base),
          dueDate: nextDueDate,
          daysLeft: this.daysUntil(nextDueDate),
          amount: toApi(next),
        },
        overdue,
        futureInstallments: toApi(
          sum(mine.filter((i) => i.dueMonth > base).map((i) => i.amount)),
        ),
        activePlans: plansByCard.get(c.id) ?? 0,
      };
    });
  }

  /**
   * Resúmenes de una tarjeta mes a mes: los últimos 3 pagados (historial), los
   * pendientes atrasados y los próximos `months`.
   */
  async statements(userId: string, cardId: string, months = 12) {
    const card = await this.ownedCard(this.prisma, userId, cardId);
    const base = this.baseDueMonth(card.dueDay);
    const from = addMonths(base, -3);
    const to = addMonths(base, months - 1);
    const rows = await this.prisma.installment.findMany({
      where: {
        plan: {
          userId,
          financialAccountId: card.id,
          status: { not: 'CANCELLED' },
        },
        OR: [
          { dueMonth: { gte: from, lte: to } },
          { dueMonth: { lt: from }, paidAt: null },
        ],
      },
      include: {
        plan: {
          select: {
            id: true,
            description: true,
            merchant: true,
            installmentsCount: true,
            origin: true,
          },
        },
      },
      orderBy: [{ dueMonth: 'asc' }, { amount: 'desc' }],
    });
    const byMonth = new Map<string, typeof rows>();
    for (const r of rows)
      byMonth.set(r.dueMonth, [...(byMonth.get(r.dueMonth) ?? []), r]);
    if (!byMonth.has(base)) byMonth.set(base, []);

    return {
      accountId: card.id,
      name: card.name,
      closingDay: card.closingDay,
      dueDay: card.dueDay,
      currentMonth: base,
      statements: [...byMonth.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, items]) => {
          const total = sum(items.map((i) => i.amount));
          const unpaid = sum(
            items.filter((i) => !i.paidAt).map((i) => i.amount),
          );
          const due = dueDate(month, card.dueDay);
          return {
            month,
            label: monthLabel(month),
            dueDate: due,
            daysLeft: this.daysUntil(due),
            status:
              items.length > 0 && unpaid.isZero()
                ? 'PAID'
                : month < base
                  ? 'OVERDUE'
                  : month === base
                    ? 'CURRENT'
                    : 'UPCOMING',
            total: toApi(total),
            unpaid: toApi(unpaid),
            interest: toApi(sum(items.map((i) => i.interestPart))),
            items: items.map((i) => ({
              installmentId: i.id,
              planId: i.plan.id,
              description: i.plan.description,
              merchant: i.plan.merchant,
              number: i.number,
              count: i.plan.installmentsCount,
              amount: toApi(i.amount),
              interestPart: toApi(i.interestPart),
              paid: i.paidAt !== null,
            })),
          };
        }),
    };
  }

  async plans(userId: string, cardId?: string, includeFinished = false) {
    const rows = await this.prisma.installmentPlan.findMany({
      where: {
        userId,
        ...(cardId && { financialAccountId: cardId }),
        status: includeFinished ? { not: 'CANCELLED' } : 'ACTIVE',
        installmentsCount: { gt: 1 },
      },
      include: { installments: true },
      orderBy: [{ status: 'asc' }, { purchaseDate: 'desc' }],
    });
    return rows.map((p) => this.presentPlan(p));
  }

  // ─── Comandos ────────────────────────────────────────────────────────────

  /** Cuotas que ya venías pagando: arma el cronograma y (opcional) suma la deuda pendiente. */
  async createExisting(userId: string, dto: CreateExistingPlanDto) {
    if (dto.paidCount >= dto.installmentsCount)
      throw new BadRequestException(
        'Si ya pagaste todas las cuotas, no hace falta cargar el plan.',
      );
    const installmentAmount = money(dto.installmentAmount);
    if (installmentAmount.lte(0))
      throw new BadRequestException('El valor de la cuota debe ser mayor a 0.');
    const totalAmount = installmentAmount.times(dto.installmentsCount);
    const principal = dto.principal ? money(dto.principal) : totalAmount;
    if (principal.lte(0) || principal.gt(totalAmount))
      throw new BadRequestException(
        'El precio de contado debe ser mayor a 0 y no puede superar el total de las cuotas.',
      );
    const firstDueMonth = addMonths(dto.nextDueMonth, -dto.paidCount);

    return this.ledger.transaction(async (tx) => {
      const card = await this.ownedCard(tx, userId, dto.accountId);
      if (!card.isActive)
        throw new BadRequestException('La tarjeta está archivada.');
      const schedule = buildSchedule(
        principal,
        totalAmount,
        dto.installmentsCount,
        firstDueMonth,
      );
      const remaining = sum(
        schedule.filter((s) => s.number > dto.paidCount).map((s) => s.amount),
      );
      let entryId: string | null = null;
      if (dto.registerDebt !== false) {
        // No es un gasto de este mes (la compra fue antes de usar la app): es deuda
        // preexistente, contra "saldo inicial", como cuando se crea la cuenta.
        const entry = await this.ledger.postEntry(tx, {
          userId,
          type: 'OPENING_BALANCE',
          date: new Date(),
          description: `Cuotas pendientes · ${dto.description.trim()}`,
          merchant: dto.merchant?.trim() || null,
          postings: [
            {
              ledgerAccountId: card.ledgerAccount.id,
              amount: remaining.negated(),
              currency: card.currency,
            },
            {
              ledgerAccountId: await this.ledger.systemAccountId(
                tx,
                userId,
                'OPENING_BALANCE',
                card.currency,
              ),
              amount: remaining,
              currency: card.currency,
            },
          ],
        });
        entryId = entry.id;
      }
      const now = new Date();
      const paid = new Map(
        Array.from({ length: dto.paidCount }, (_, i) => [
          i + 1,
          { paidAt: now, paymentEntryId: null },
        ]),
      );
      const plan = await this.installments.createPlan(
        tx,
        userId,
        entryId,
        {
          financialAccountId: card.id,
          currency: card.currency,
          description: dto.description.trim(),
          merchant: dto.merchant?.trim() || null,
          purchaseDate: new Date(`${firstDueMonth}-01T12:00:00Z`),
          principal,
          totalAmount,
          count: dto.installmentsCount,
          firstDueMonth,
        },
        'EXISTING',
        paid,
      );
      await this.audit.record(
        tx,
        userId,
        'INSTALLMENT_PLAN_CREATED',
        'InstallmentPlan',
        plan.id,
        null,
        {
          ...plan,
          remaining,
        },
      );
      return this.presentPlan(plan);
    });
  }

  /**
   * Cancela un plan. Si tiene asiento (compra o deuda pendiente) se anula con un
   * reverso: la deuda de la tarjeta y los gastos vuelven atrás, con auditoría.
   */
  async cancelPlan(userId: string, planId: string) {
    return this.ledger.transaction(async (tx) => {
      const plan = await tx.installmentPlan.findFirst({
        where: { id: planId, userId },
      });
      if (!plan) throw new NotFoundException('Plan de cuotas no encontrado.');
      if (plan.status === 'CANCELLED')
        throw new ConflictException('El plan ya estaba cancelado.');
      if (plan.entryId) {
        const entry = await tx.journalEntry.findUnique({
          where: { id: plan.entryId },
        });
        if (entry && !entry.voidedAt)
          await this.ledger.reverseEntry(
            tx,
            userId,
            plan.entryId,
            'Plan de cuotas cancelado',
          );
      }
      await tx.installmentPlan.update({
        where: { id: plan.id },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      await this.audit.record(
        tx,
        userId,
        'INSTALLMENT_PLAN_CANCELLED',
        'InstallmentPlan',
        plan.id,
        plan,
        null,
      );
      return { cancelled: true };
    });
  }

  /**
   * Pagar el resumen de un mes: registra la transferencia (cuenta → tarjeta) y
   * marca sus cuotas como pagadas. Un pago parcial reduce la deuda pero no marca
   * el resumen como pagado.
   */
  async payStatement(
    userId: string,
    cardId: string,
    month: string,
    dto: PayStatementDto,
  ) {
    if (!isMonth(month))
      throw new BadRequestException('Mes inválido (YYYY-MM).');
    return this.ledger.transaction(async (tx) => {
      const card = await this.ownedCard(tx, userId, cardId);
      const pending = await tx.installment.findMany({
        where: {
          dueMonth: month,
          paidAt: null,
          plan: { userId, financialAccountId: card.id, status: 'ACTIVE' },
        },
      });
      const due = sum(pending.map((i) => i.amount));
      const amount = dto.amount ? money(dto.amount) : due;
      if (amount.lte(0))
        throw new BadRequestException('No hay nada pendiente en ese resumen.');
      const date = dto.date ? new Date(dto.date) : new Date();

      let paymentEntryId: string | null = null;
      if (dto.fromAccountId) {
        const from = await this.ledger.getOwnedAccount(
          tx,
          userId,
          dto.fromAccountId,
        );
        if (from.id === card.id)
          throw new BadRequestException('Elegí otra cuenta para pagar.');
        if (!from.isActive)
          throw new BadRequestException('La cuenta de origen está archivada.');
        if (from.currency !== card.currency)
          throw new BadRequestException(
            `La tarjeta está en ${card.currency} y la cuenta en ${from.currency}: hacé primero el cambio de moneda.`,
          );
        const entry = await this.ledger.postEntry(tx, {
          userId,
          type: 'TRANSFER',
          date,
          description: `Pago resumen ${card.name} · ${monthLabel(month)}`,
          postings: [
            {
              ledgerAccountId: from.ledgerAccount.id,
              amount: amount.negated(),
              currency: card.currency,
            },
            // Tarjeta (pasivo): un débito reduce la deuda.
            {
              ledgerAccountId: card.ledgerAccount.id,
              amount,
              currency: card.currency,
            },
          ],
        });
        paymentEntryId = entry.id;
      }

      const covers = amount.gte(due) && pending.length > 0;
      if (covers) {
        await tx.installment.updateMany({
          where: { id: { in: pending.map((i) => i.id) } },
          data: { paidAt: date, paymentEntryId },
        });
        await this.completeFinishedPlans(tx, [
          ...new Set(pending.map((i) => i.planId)),
        ]);
      }
      await this.audit.record(
        tx,
        userId,
        'CARD_STATEMENT_PAID',
        'FinancialAccount',
        card.id,
        null,
        {
          month,
          due,
          amount,
          paymentEntryId,
          markedPaid: covers,
        },
      );
      return {
        month,
        due: toApi(due),
        paid: toApi(amount),
        markedPaid: covers,
        partial: !covers && pending.length > 0,
        paymentEntryId,
      };
    });
  }

  /** Deshace la marca de pagado (no anula la transferencia: eso se hace desde Movimientos). */
  async unmarkStatement(userId: string, cardId: string, month: string) {
    if (!isMonth(month))
      throw new BadRequestException('Mes inválido (YYYY-MM).');
    return this.ledger.transaction(async (tx) => {
      const card = await this.ownedCard(tx, userId, cardId);
      const paid = await tx.installment.findMany({
        where: {
          dueMonth: month,
          paidAt: { not: null },
          plan: {
            userId,
            financialAccountId: card.id,
            status: { not: 'CANCELLED' },
          },
        },
        select: { id: true, planId: true },
      });
      await tx.installment.updateMany({
        where: { id: { in: paid.map((p) => p.id) } },
        data: { paidAt: null, paymentEntryId: null },
      });
      await tx.installmentPlan.updateMany({
        where: {
          id: { in: [...new Set(paid.map((p) => p.planId))] },
          status: 'COMPLETED',
        },
        data: { status: 'ACTIVE' },
      });
      await this.audit.record(
        tx,
        userId,
        'CARD_STATEMENT_UNMARKED',
        'FinancialAccount',
        card.id,
        { month },
        null,
      );
      return { month, unmarked: paid.length };
    });
  }

  private async completeFinishedPlans(
    tx: Prisma.TransactionClient,
    planIds: string[],
  ) {
    for (const id of planIds) {
      const left = await tx.installment.count({
        where: { planId: id, paidAt: null },
      });
      if (left === 0)
        await tx.installmentPlan.update({
          where: { id },
          data: { status: 'COMPLETED' },
        });
    }
  }

  // ─── Compromisos y disponible para gastar ────────────────────────────────

  /**
   * Cuánta plata ya está comprometida cada mes y cuánto queda libre.
   *
   *   libre(m) = ingreso esperado − cuotas de tarjeta que vencen en m − gastos fijos (sin tarjeta)
   *
   * Mes actual: además resta lo ya gastado fuera de tarjetas y solo cuenta los fijos
   * que todavía no aparecieron este mes. Las compras con tarjeta del mes no se restan
   * acá: ya figuran como cuotas en los resúmenes siguientes.
   */
  async commitments(userId: string, months = 12) {
    const currency = 'ARS';
    const cm = this.reports.currentMonth();
    const end = addMonths(cm, months - 1);
    const [flow, pending, fixed, spentOutside, cards] = await Promise.all([
      this.reports.cashFlow(userId, 4, currency),
      this.prisma.installment.findMany({
        where: {
          paidAt: null,
          dueMonth: { lte: end },
          plan: { userId, status: 'ACTIVE', currency },
        },
        select: {
          dueMonth: true,
          amount: true,
          plan: { select: { financialAccountId: true } },
        },
      }),
      this.fixedOutsideCards(userId, cm, currency),
      this.spentOutsideCards(userId, cm, currency),
      this.prisma.financialAccount.findMany({
        where: { userId, type: 'CREDIT_CARD' },
        select: { id: true, name: true, color: true },
      }),
    ]);

    // Ingreso esperado: promedio de los meses cerrados recientes con ingresos.
    const closed = flow.slice(0, -1).filter((m) => money(m.income).gt(0));
    const current = flow.at(-1)!;
    const expectedIncome = closed.length
      ? sum(closed.map((m) => money(m.income)))
          .div(closed.length)
          .toDecimalPlaces(2)
      : money(current.income);
    const incomeBasis = closed.length
      ? `promedio de ${closed.length} mes${closed.length > 1 ? 'es' : ''} anterior${closed.length > 1 ? 'es' : ''}`
      : money(current.income).gt(0)
        ? 'ingresos cargados este mes'
        : 'sin ingresos cargados';
    // Si este mes ya entró más de lo esperado, se usa lo real.
    const incomeThisMonth = Decimal.max(expectedIncome, money(current.income));

    const cardName = new Map(cards.map((c) => [c.id, c]));
    const fixedTotal = sum(fixed.map((f) => f.average));
    const fixedPendingNow = sum(
      fixed.filter((f) => !f.seenThisMonth).map((f) => f.average),
    );

    const series = Array.from({ length: months }, (_, i) => {
      const month = addMonths(cm, i);
      // Cuotas atrasadas (sin marcar como pagadas) se suman al mes actual.
      const items = pending.filter((p) =>
        i === 0 ? p.dueMonth <= month : p.dueMonth === month,
      );
      const byCard = new Map<string, Decimal>();
      for (const p of items)
        byCard.set(
          p.plan.financialAccountId,
          (byCard.get(p.plan.financialAccountId) ?? ZERO).plus(p.amount),
        );
      const installments = sum(items.map((p) => p.amount));
      const income = i === 0 ? incomeThisMonth : expectedIncome;
      const fixedM = i === 0 ? fixedPendingNow : fixedTotal;
      const spent = i === 0 ? spentOutside : ZERO;
      const free = income.minus(installments).minus(fixedM).minus(spent);
      return {
        month,
        label: monthLabel(month),
        income: toApi(income),
        installments: toApi(installments),
        fixed: toApi(fixedM),
        spentOutsideCards: toApi(spent),
        free: toApi(free),
        /** % del ingreso que se llevan las cuotas (relación cuota/ingreso). */
        installmentsToIncomePct: income.gt(0)
          ? Math.round(installments.div(income).times(1000).toNumber()) / 10
          : null,
        byCard: [...byCard.entries()].map(([id, amount]) => ({
          accountId: id,
          name: cardName.get(id)?.name ?? 'Tarjeta',
          color: cardName.get(id)?.color ?? null,
          amount: toApi(amount),
        })),
      };
    });

    const t = localParts(new Date(), APP_TZ);
    const daysInMonth = new Date(Date.UTC(t.year, t.month, 0)).getUTCDate();
    const daysLeft = daysInMonth - t.day + 1;
    const freeNow = money(series[0].free);

    return {
      currency,
      month: cm,
      expectedIncome: toApi(expectedIncome),
      incomeBasis,
      fixedExpenses: fixed.map((f) => ({
        description: f.description,
        average: toApi(f.average),
        months: f.months,
        seenThisMonth: f.seenThisMonth,
      })),
      current: {
        available: toApi(freeNow),
        daysLeft,
        perDay: toApi(
          freeNow.gt(0) ? freeNow.div(daysLeft).toDecimalPlaces(2) : ZERO,
        ),
      },
      futureInstallmentsTotal: toApi(
        sum(pending.filter((p) => p.dueMonth > cm).map((p) => p.amount)),
      ),
      lastInstallmentMonth: pending.reduce<string | null>(
        (m, p) => (!m || p.dueMonth > m ? p.dueMonth : m),
        null,
      ),
      months: series,
    };
  }

  /**
   * Gastos fijos pagados FUERA de tarjetas (alquiler, expensas, servicios en débito):
   * misma descripción en ≥ 3 de los últimos 6 meses cerrados. Los fijos con tarjeta
   * no se cuentan acá porque ya entran por el resumen.
   */
  private async fixedOutsideCards(
    userId: string,
    cm: string,
    currency: string,
  ) {
    const from = addMonths(cm, -6);
    const rows = await this.prisma.$queryRaw<
      { label: string; months: bigint; avg: Decimal; seen: boolean }[]
    >`
      WITH x AS (
        SELECT lower(regexp_replace(e.description, '[^[:alpha:] ]', '', 'g')) AS key,
               e.description AS label,
               to_char(e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}, 'YYYY-MM') AS month,
               SUM(p.amount) AS amount
        FROM "JournalEntry" e
        JOIN "Posting" p ON p."entryId" = e.id
        JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
        WHERE e."userId" = ${userId} AND e.type = 'EXPENSE' AND e."voidedAt" IS NULL
          AND la."systemCode" = 'EXPENSES' AND p.currency = ${currency}
          AND (e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}) >= ${from + '-01'}::date
          AND NOT EXISTS (
            SELECT 1 FROM "Posting" p2
            JOIN "LedgerAccount" la2 ON la2.id = p2."ledgerAccountId"
            JOIN "FinancialAccount" fa ON fa.id = la2."financialAccountId"
            WHERE p2."entryId" = e.id AND fa.type = 'CREDIT_CARD')
        GROUP BY e.id
      )
      SELECT max(label) AS label,
             count(DISTINCT month) FILTER (WHERE month < ${cm}) AS months,
             avg(amount) FILTER (WHERE month < ${cm}) AS avg,
             bool_or(month = ${cm}) AS seen
      FROM x WHERE length(trim(key)) >= 3
      GROUP BY key
      HAVING count(DISTINCT month) FILTER (WHERE month < ${cm}) >= 3
      ORDER BY avg(amount) FILTER (WHERE month < ${cm}) DESC LIMIT 15`;
    return rows.map((r) => ({
      description: r.label,
      months: Number(r.months),
      average: new Decimal(r.avg).toDecimalPlaces(2),
      seenThisMonth: r.seen,
    }));
  }

  /** Gastado este mes desde cuentas que no son tarjeta (efectivo, débito, billeteras). */
  private async spentOutsideCards(
    userId: string,
    cm: string,
    currency: string,
  ) {
    const [row] = await this.prisma.$queryRaw<{ total: Decimal | null }[]>`
      SELECT SUM(p.amount) AS total
      FROM "Posting" p
      JOIN "JournalEntry" e ON e.id = p."entryId"
      JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
      WHERE la."userId" = ${userId} AND la."systemCode" = 'EXPENSES' AND p.currency = ${currency}
        AND to_char(e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}, 'YYYY-MM') = ${cm}
        AND NOT EXISTS (
          SELECT 1 FROM "Posting" p2
          JOIN "LedgerAccount" la2 ON la2.id = p2."ledgerAccountId"
          JOIN "FinancialAccount" fa ON fa.id = la2."financialAccountId"
          WHERE p2."entryId" = e.id AND fa.type = 'CREDIT_CARD')`;
    return new Decimal(row?.total ?? 0);
  }

  /** Para el copiloto: compromisos resumidos sin detalle por ítem. */
  async commitmentsForAi(userId: string) {
    const [c, o] = await Promise.all([
      this.commitments(userId, 6),
      this.overview(userId),
    ]);
    return {
      month: c.month,
      expectedIncome: c.expectedIncome,
      incomeBasis: c.incomeBasis,
      availableThisMonth: c.current.available,
      perDayThisMonth: c.current.perDay,
      futureInstallmentsTotal: c.futureInstallmentsTotal,
      lastInstallmentMonth: c.lastInstallmentMonth,
      months: c.months.map((m) => ({
        month: m.month,
        installments: m.installments,
        fixed: m.fixed,
        free: m.free,
        installmentsToIncomePct: m.installmentsToIncomePct,
      })),
      cards: o.map((x) => ({
        name: x.name,
        debt: x.debt,
        nextStatement: x.nextStatement,
        overdue: x.overdue,
        utilizationPct: x.utilizationPct,
      })),
    };
  }
}
