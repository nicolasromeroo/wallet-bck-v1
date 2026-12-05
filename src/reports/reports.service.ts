import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Decimal, ZERO, toApi } from 'src/ledger/money';
import { PrismaService } from 'src/prisma/prisma.service';

/** Zona horaria para cortar meses (un gasto del 31 a las 22 h es de ese mes, no del siguiente). */
export const APP_TZ =
  process.env.APP_TIMEZONE || 'America/Argentina/Buenos_Aires';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface MonthFlow {
  month: string; // YYYY-MM
  income: string;
  expenses: string;
  net: string;
  savingsRate: number | null; // % del ingreso
}

/**
 * Métricas financieras determinísticas sobre el ledger. Son la única fuente de
 * números para el dashboard y para las herramientas de la IA: el modelo nunca
 * calcula importes por su cuenta.
 */
@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Mes actual (YYYY-MM) en la zona horaria de la app. */
  currentMonth(now = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: APP_TZ,
      year: 'numeric',
      month: '2-digit',
    })
      .format(now)
      .slice(0, 7);
  }

  shiftMonth(month: string, delta: number): string {
    const [y, m] = month.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /** Ingresos y gastos por mes (los reversos restan en su mes; transferencias y ajustes no cuentan). */
  async cashFlow(
    userId: string,
    months = 6,
    currency = 'ARS',
  ): Promise<MonthFlow[]> {
    const n = Math.min(Math.max(Math.trunc(months), 1), 36);
    const last = this.currentMonth();
    const first = this.shiftMonth(last, -(n - 1));
    const rows = await this.prisma.$queryRaw<
      { month: string; income: Decimal | null; expenses: Decimal | null }[]
    >`
      SELECT to_char(date_trunc('month', e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}), 'YYYY-MM') AS month,
             SUM(CASE WHEN la."systemCode" = 'INCOME' THEN -p.amount ELSE 0 END) AS income,
             SUM(CASE WHEN la."systemCode" = 'EXPENSES' THEN p.amount ELSE 0 END) AS expenses
      FROM "Posting" p
      JOIN "JournalEntry" e ON e.id = p."entryId"
      JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
      WHERE la."userId" = ${userId}
        AND la."systemCode" IN ('INCOME', 'EXPENSES')
        AND p.currency = ${currency}
        AND (e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}) >= ${first + '-01'}::date
      GROUP BY 1`;
    const byMonth = new Map(rows.map((r) => [r.month, r]));
    return Array.from({ length: n }, (_, i) => {
      const month = this.shiftMonth(first, i);
      const r = byMonth.get(month);
      const income = new Decimal(r?.income ?? 0);
      const expenses = new Decimal(r?.expenses ?? 0);
      const net = income.minus(expenses);
      return {
        month,
        income: toApi(income),
        expenses: toApi(expenses),
        net: toApi(net),
        savingsRate: income.gt(0)
          ? Math.round(net.div(income).times(1000).toNumber()) / 10
          : null,
      };
    });
  }

  /**
   * Patrimonio neto al cierre de cada mes (Σ movimientos de cuentas propias hasta esa fecha).
   * `spendable`: deja afuera las cuentas de ahorro e inversión (plata que no es para gastar).
   */
  async netWorthSeries(
    userId: string,
    months = 12,
    currency = 'ARS',
    spendable = false,
  ) {
    const excluded = spendable ? ['SAVINGS', 'INVESTMENT'] : ['__none__'];
    const n = Math.min(Math.max(Math.trunc(months), 1), 36);
    const last = this.currentMonth();
    const first = this.shiftMonth(last, -(n - 1));
    const rows = await this.prisma.$queryRaw<
      { month: string; balance: Decimal | null }[]
    >`
      WITH m AS (
        SELECT generate_series(${first + '-01'}::date, ${last + '-01'}::date, interval '1 month')::date AS start
      )
      SELECT to_char(m.start, 'YYYY-MM') AS month,
        (SELECT COALESCE(SUM(p.amount), 0)
           FROM "Posting" p
           JOIN "JournalEntry" e ON e.id = p."entryId"
           JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
           JOIN "FinancialAccount" fa ON fa.id = la."financialAccountId"
          WHERE la."userId" = ${userId}
            AND fa.type::text NOT IN (${Prisma.join(excluded)})
            AND p.currency = ${currency}
            AND (e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}) < (m.start + interval '1 month')) AS balance
      FROM m ORDER BY m.start`;
    return rows.map((r) => ({
      month: r.month,
      netWorth: toApi(new Decimal(r.balance ?? 0)),
    }));
  }

  /** Gasto por categoría en un mes, con el promedio de los 3 meses anteriores para comparar. */
  async categoryTrend(userId: string, month: string, currency = 'ARS') {
    if (!MONTH_RE.test(month)) month = this.currentMonth();
    const from = this.shiftMonth(month, -3);
    const rows = await this.prisma.$queryRaw<
      {
        month: string;
        slug: string | null;
        name: string | null;
        total: Decimal;
      }[]
    >`
      SELECT to_char(date_trunc('month', e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}), 'YYYY-MM') AS month,
             c.slug, c.name, SUM(p.amount) AS total
      FROM "Posting" p
      JOIN "JournalEntry" e ON e.id = p."entryId"
      JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      WHERE la."userId" = ${userId} AND la."systemCode" = 'EXPENSES' AND p.currency = ${currency}
        AND (e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}) >= ${from + '-01'}::date
        AND (e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}) < (${month + '-01'}::date + interval '1 month')
      GROUP BY 1, 2, 3`;
    const cats = new Map<
      string,
      { slug: string; name: string; current: Decimal; prev: Decimal }
    >();
    for (const r of rows) {
      const key = r.slug ?? 'UNCATEGORIZED';
      const c = cats.get(key) ?? {
        slug: key,
        name: r.name ?? 'Sin clasificar',
        current: ZERO,
        prev: ZERO,
      };
      if (r.month === month) c.current = c.current.plus(r.total);
      else c.prev = c.prev.plus(r.total);
      cats.set(key, c);
    }
    return [...cats.values()]
      .map((c) => {
        const avg = c.prev.div(3);
        return {
          slug: c.slug,
          name: c.name,
          total: toApi(c.current),
          avgPrev3Months: toApi(avg),
          changePct: avg.gt(0)
            ? Math.round(c.current.minus(avg).div(avg).times(1000).toNumber()) /
              10
            : null,
        };
      })
      .filter((c) => c.total !== '0.00' || c.avgPrev3Months !== '0.00')
      .sort((a, b) => Number(b.total) - Number(a.total));
  }

  /**
   * Gastos recurrentes detectados: misma descripción normalizada en ≥ 2 meses
   * distintos de los últimos 6. Heurística determinística (no IA).
   */
  async recurring(userId: string) {
    const from = this.shiftMonth(this.currentMonth(), -5);
    const rows = await this.prisma.$queryRaw<
      {
        key: string;
        label: string;
        months: bigint;
        occurrences: bigint;
        avg: Decimal;
        last: Decimal;
        lastDate: Date;
      }[]
    >`
      WITH x AS (
        SELECT lower(regexp_replace(e.description, '[^[:alpha:] ]', '', 'g')) AS key,
               e.description AS label, e.date, SUM(p.amount) AS amount
        FROM "JournalEntry" e
        JOIN "Posting" p ON p."entryId" = e.id
        JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
        WHERE e."userId" = ${userId} AND e.type = 'EXPENSE' AND e."voidedAt" IS NULL
          AND la."systemCode" = 'EXPENSES'
          AND (e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}) >= ${from + '-01'}::date
        GROUP BY e.id
      )
      SELECT key, max(label) AS label,
             count(DISTINCT date_trunc('month', date)) AS months, count(*) AS occurrences,
             avg(amount) AS avg,
             (array_agg(amount ORDER BY date DESC))[1] AS last, max(date) AS "lastDate"
      FROM x WHERE length(trim(key)) >= 3
      GROUP BY key HAVING count(DISTINCT date_trunc('month', date)) >= 2
      ORDER BY avg(amount) DESC LIMIT 20`;
    return rows.map((r) => ({
      description: r.label,
      months: Number(r.months),
      occurrences: Number(r.occurrences),
      averageAmount: toApi(new Decimal(r.avg)),
      lastAmount: toApi(new Decimal(r.last)),
      lastDate: r.lastDate.toISOString(),
      // Aumento del último pago respecto del promedio: posible suba de precio.
      lastVsAvgPct: new Decimal(r.avg).gt(0)
        ? Math.round(
            new Decimal(r.last).minus(r.avg).div(r.avg).times(1000).toNumber(),
          ) / 10
        : null,
    }));
  }

  /** Resumen de un mes: totales, tasa de ahorro, ritmo diario y top categorías. */
  async monthSummary(userId: string, month?: string) {
    const target = month && MONTH_RE.test(month) ? month : this.currentMonth();
    const current = this.currentMonth();
    const flows = await this.cashFlow(
      userId,
      monthsBetween(target, current) + 1,
    );
    const flow = flows.find((f) => f.month === target)!;
    const isCurrent = target === current;
    const [y, m] = target.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const today = Number(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: APP_TZ,
        day: '2-digit',
      }).format(new Date()),
    );
    const daysElapsed = isCurrent ? today : daysInMonth;
    const expenses = new Decimal(flow.expenses);
    const dailyAvg = daysElapsed > 0 ? expenses.div(daysElapsed) : ZERO;
    return {
      month: target,
      isCurrentMonth: isCurrent,
      daysElapsed,
      daysInMonth,
      income: flow.income,
      expenses: flow.expenses,
      net: flow.net,
      savingsRate: flow.savingsRate,
      dailyAverageExpense: toApi(dailyAvg),
      projectedMonthExpenses: isCurrent
        ? toApi(dailyAvg.times(daysInMonth))
        : flow.expenses,
      topCategories: (await this.categoryTrend(userId, target)).slice(0, 6),
    };
  }
}

function monthsBetween(a: string, b: string) {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return Math.max(0, (by - ay) * 12 + (bm - am));
}
