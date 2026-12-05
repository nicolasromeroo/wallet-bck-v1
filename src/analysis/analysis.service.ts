import { Injectable } from '@nestjs/common';
import { Decimal } from 'src/ledger/money';
import { AccountsService } from 'src/accounts/accounts.service';
import { MacroService } from 'src/macro/macro.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { APP_TZ, ReportsService } from 'src/reports/reports.service';
import {
  addMonths,
  decomposeChange,
  inflationFactors,
  mean,
  pareto,
  pct,
  projectMonth,
  recurringKey,
  round2,
  significance,
} from './analysis.math';

/**
 * Grupos de gasto por categoría por defecto. "Esencial" = lo que cuesta vivir;
 * "discrecional" = lo que se puede recortar; "financiero" = costo de la plata
 * (comisiones, intereses). Las categorías propias del usuario van a "otras".
 */
export type SpendGroup =
  | 'esencial'
  | 'discrecional'
  | 'financiero'
  | 'sin_clasificar'
  | 'otras';

const GROUP_BY_SLUG: Record<string, SpendGroup> = {
  ALMACEN: 'esencial',
  SALUD: 'esencial',
  SERVICIOS: 'esencial',
  HOGAR: 'esencial',
  EDUCACION: 'esencial',
  COLECTIVO: 'esencial',
  LIMPIEZA: 'esencial',
  MASCOTAS: 'esencial',
  COMIDA: 'discrecional',
  UBER: 'discrecional',
  ENTRETENIMIENTO: 'discrecional',
  SUSCRIPCIONES: 'discrecional',
  TECNOLOGIA: 'discrecional',
  ROPA: 'discrecional',
  OTROS: 'discrecional',
  FEES: 'financiero',
  INTERESES: 'financiero',
  UNCATEGORIZED: 'sin_clasificar',
};
const groupOf = (slug: string | null): SpendGroup =>
  slug ? (GROUP_BY_SLUG[slug] ?? 'otras') : 'otras';

const LIQUID_TYPES = new Set(['CASH', 'WALLET', 'BANK', 'SAVINGS']);
const WEEKDAYS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const DAY_MS = 86_400_000;

interface Line {
  amount: number;
  day: string; // YYYY-MM-DD local
  month: string;
  entryId: string;
  label: string;
  key: string;
  categoryId: string | null;
  slug: string | null;
  categoryName: string;
  color: string | null;
  group: SpendGroup;
  onCard: boolean;
}

const sumOf = (ls: Line[]) => ls.reduce((a, l) => a + l.amount, 0);
const money = (n: number) => round2(n).toFixed(2);

/**
 * Análisis financiero determinístico sobre el ledger: tendencias reales (con
 * inflación y en dólares), estructura del gasto, desvíos por categoría con su
 * causa (cantidad vs. precio), concentración, estacionalidad semanal, proyección
 * con rango y colchón de emergencia. La IA puede leer esto, nunca calcularlo.
 */
@Injectable()
export class AnalysisService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
    private readonly accounts: AccountsService,
    private readonly macro: MacroService,
  ) {}

  private async lines(userId: string, fromDay: string): Promise<Line[]> {
    const rows = await this.prisma.$queryRaw<
      {
        amount: Decimal;
        day: string;
        entryId: string;
        description: string;
        merchant: string | null;
        categoryId: string | null;
        slug: string | null;
        categoryName: string | null;
        color: string | null;
        onCard: boolean;
      }[]
    >`
      SELECT p.amount, to_char(e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}, 'YYYY-MM-DD') AS day,
             e.id AS "entryId", e.description, e.merchant,
             c.id AS "categoryId", c.slug, c.name AS "categoryName", c.color,
             EXISTS (
               SELECT 1 FROM "Posting" p2
               JOIN "LedgerAccount" la2 ON la2.id = p2."ledgerAccountId"
               JOIN "FinancialAccount" fa ON fa.id = la2."financialAccountId"
               WHERE p2."entryId" = e.id AND fa.type = 'CREDIT_CARD') AS "onCard"
      FROM "Posting" p
      JOIN "JournalEntry" e ON e.id = p."entryId"
      JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      WHERE la."userId" = ${userId} AND la."systemCode" = 'EXPENSES' AND p.currency = 'ARS'
        AND e."voidedAt" IS NULL AND e.type <> 'REVERSAL'
        AND (e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}) >= ${fromDay}::date`;
    return rows.map((r) => {
      const label = (r.merchant || r.description).trim();
      return {
        amount: new Decimal(r.amount).toNumber(),
        day: r.day,
        month: r.day.slice(0, 7),
        entryId: r.entryId,
        label,
        key: recurringKey(label),
        categoryId: r.categoryId,
        slug: r.slug,
        categoryName: r.categoryName ?? 'Sin categoría',
        color: r.color,
        group: groupOf(r.slug),
        onCard: r.onCard,
      };
    });
  }

  async overview(userId: string, monthsBack = 12, refMonth?: string) {
    const n = Math.min(Math.max(Math.trunc(monthsBack), 6), 24);
    const cm = this.reports.currentMonth();
    const first = addMonths(cm, -(n - 1));
    const lastClosed = addMonths(cm, -1);
    const ref =
      refMonth && refMonth <= cm && refMonth >= first ? refMonth : lastClosed;
    // 6 meses extra antes del período: historia para detectar fijos y desvíos.
    const dataFrom = addMonths(first, -6);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: APP_TZ }).format(
      new Date(),
    );

    const [all, flow, macro, accounts, excludedNotes] = await Promise.all([
      this.lines(userId, `${dataFrom}-01`),
      this.reports.cashFlow(userId, n),
      this.macro.data(),
      this.accounts.list(userId),
      // Gastos explicados como extraordinarios en la Bitácora: siguen contando en el
      // total del mes (la plata salió), pero no ensucian promedios, desvíos ni fijos.
      this.prisma.note.findMany({
        where: { userId, excludeFromStats: true, entityType: 'ENTRY' },
        select: { entityId: true },
      }),
    ]);
    const excluded = new Set(excludedNotes.map((x) => x.entityId!));
    const forStats = (ls: Line[]) => ls.filter((l) => !excluded.has(l.entryId));
    const months = Array.from({ length: n }, (_, i) => addMonths(first, i));
    const byMonth = new Map<string, Line[]>();
    for (const l of all)
      byMonth.set(l.month, [...(byMonth.get(l.month) ?? []), l]);
    const monthLines = (m: string) => byMonth.get(m) ?? [];
    const income = new Map(flow.map((f) => [f.month, Number(f.income)]));

    // ── Gastos fijos: misma descripción/comercio en ≥ 3 de los 6 meses cerrados previos.
    const fixedWindow = Array.from({ length: 6 }, (_, i) =>
      addMonths(cm, -6 + i),
    );
    const seenIn = new Map<string, Set<string>>();
    const fixedAmounts = new Map<string, number[]>();
    for (const m of fixedWindow)
      for (const l of forStats(monthLines(m))) {
        if (l.key.length < 3) continue;
        seenIn.set(l.key, (seenIn.get(l.key) ?? new Set()).add(m));
      }
    const fixedKeys = new Set(
      [...seenIn].filter(([, s]) => s.size >= 3).map(([k]) => k),
    );
    for (const m of fixedWindow) {
      const perKey = new Map<string, number>();
      for (const l of forStats(monthLines(m)))
        if (fixedKeys.has(l.key))
          perKey.set(l.key, (perKey.get(l.key) ?? 0) + l.amount);
      for (const [k, v] of perKey)
        fixedAmounts.set(k, [...(fixedAmounts.get(k) ?? []), v]);
    }
    const isFixed = (l: Line) => fixedKeys.has(l.key);

    // ── Serie mensual: nominal, real (pesos de hoy) y en dólares MEP.
    const { factors, estimatedMonths } = inflationFactors(
      months,
      cm,
      macro.inflation,
    );
    const monthly = months.map((m) => {
      const ls = monthLines(m);
      const expenses = sumOf(ls);
      const inc = income.get(m) ?? 0;
      const byGroup = (g: SpendGroup) => sumOf(ls.filter((l) => l.group === g));
      const mep = macro.usdMep.get(m);
      return {
        month: m,
        income: inc,
        expenses,
        net: inc - expenses,
        savingsRatePct: inc > 0 ? pct(inc - expenses, inc) : null,
        expensesReal: macro.available ? expenses * factors.get(m)! : null,
        expensesUsd: mep ? expenses / mep : null,
        usdMep: mep ?? null,
        inflationPct: macro.inflation.get(m) ?? null,
        fixed: sumOf(ls.filter(isFixed)),
        onCards: sumOf(ls.filter((l) => l.onCard)),
        groups: {
          esencial: byGroup('esencial'),
          discrecional: byGroup('discrecional'),
          financiero: byGroup('financiero'),
          sin_clasificar: byGroup('sin_clasificar'),
          otras: byGroup('otras'),
        },
      };
    });
    const closed = monthly.filter((x) => x.month < cm);
    const withData = closed.filter((x) => x.expenses > 0 || x.income > 0);
    const last3 = withData.slice(-3);
    const prev3 = withData.slice(-6, -3);
    const avg = (
      xs: typeof closed,
      f: (x: (typeof closed)[number]) => number | null,
    ) => {
      const vals = xs.map(f).filter((v): v is number => v !== null);
      return vals.length ? mean(vals) : null;
    };
    const rate = (xs: typeof closed) => {
      const inc = xs.reduce((a, x) => a + x.income, 0);
      return inc > 0
        ? pct(inc - xs.reduce((a, x) => a + x.expenses, 0), inc)
        : null;
    };
    const realNow = avg(last3, (x) => x.expensesReal);
    const realBefore = avg(prev3, (x) => x.expensesReal);
    const avgIncome3 = avg(last3, (x) => x.income) ?? 0;
    const avgExpense3 = avg(last3, (x) => x.expenses) ?? 0;

    // ── Colchón de emergencia: liquidez ÷ gasto esencial mensual (esenciales + fijos).
    const lastMep = [...macro.usdMep.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .at(-1)?.[1];
    let liquid = 0;
    let unconverted = 0;
    for (const a of accounts) {
      if (!LIQUID_TYPES.has(a.type)) continue;
      const bal = Number(a.balance);
      if (a.currency === 'ARS') liquid += bal;
      else if ((a.currency === 'USD' || a.currency === 'USDT') && lastMep)
        liquid += bal * lastMep;
      else unconverted += 1;
    }
    const essentialMonthly =
      avg(last3, (x) =>
        sumOf(
          monthLines(x.month).filter(
            (l) => l.group === 'esencial' || isFixed(l),
          ),
        ),
      ) ?? 0;

    // ── Categorías del mes analizado vs. su historia: cuánto, por qué y si es raro.
    const refLines = monthLines(ref);
    const histMonths = Array.from({ length: 6 }, (_, i) =>
      addMonths(ref, -6 + i),
    );
    const baseMonths = histMonths.slice(-3);
    const cats = new Map<
      string,
      {
        name: string;
        slug: string | null;
        color: string | null;
        group: SpendGroup;
      }
    >();
    for (const l of all) {
      const id = l.categoryId ?? 'none';
      if (!cats.has(id))
        cats.set(id, {
          name: l.categoryName,
          slug: l.slug,
          color: l.color,
          group: l.group,
        });
    }
    const stat = (id: string, m: string) => {
      const ls = forStats(monthLines(m)).filter(
        (l) => (l.categoryId ?? 'none') === id,
      );
      return {
        total: sumOf(ls),
        count: new Set(ls.map((l) => l.entryId)).size,
      };
    };
    const categories = [...cats.entries()]
      .map(([id, c]) => {
        const now = stat(id, ref);
        const base = baseMonths.map((m) => stat(id, m));
        const baseAvg = {
          total: mean(base.map((b) => b.total)),
          count: mean(base.map((b) => b.count)),
        };
        const history = histMonths.map((m) => stat(id, m).total);
        const monthsWithHistory = history.filter((h) => h > 0).length;
        const d = decomposeChange(baseAvg, now);
        const sig = significance(
          monthsWithHistory >= 3 ? history : [],
          now.total,
        );
        return {
          categoryId: id === 'none' ? null : id,
          name: c.name,
          slug: c.slug,
          color: c.color,
          group: c.group,
          total: money(now.total),
          count: now.count,
          sharePct: pct(now.total, sumOf(refLines)),
          baseline: money(baseAvg.total),
          baselineCount: round2(baseAvg.count),
          deltaPct:
            baseAvg.total > 0
              ? pct(now.total - baseAvg.total, baseAvg.total)
              : null,
          delta: money(now.total - baseAvg.total),
          countEffect: money(d.countEffect),
          ticketEffect: money(d.ticketEffect),
          ticketNow: money(d.ticketNow),
          ticketBefore: money(d.ticketBefore),
          z: sig.z,
          significance: sig.level,
          history: histMonths.map((m, i) => ({
            month: m,
            total: money(history[i]),
          })),
        };
      })
      .filter((c) => Number(c.total) > 0 || Number(c.baseline) > 0)
      .sort((a, b) => Math.abs(Number(b.delta)) - Math.abs(Number(a.delta)));

    // ── Concentración: comercios/conceptos que explican el 80 % (últimos 3 meses cerrados).
    const window3 = [addMonths(cm, -3), addMonths(cm, -2), addMonths(cm, -1)];
    const agg = new Map<
      string,
      {
        label: string;
        total: number;
        count: number;
        categoryName: string;
        fixed: boolean;
      }
    >();
    for (const m of window3)
      for (const l of monthLines(m)) {
        if (!l.key) continue;
        const a = agg.get(l.key) ?? {
          label: l.label,
          total: 0,
          count: 0,
          categoryName: l.categoryName,
          fixed: fixedKeys.has(l.key),
        };
        a.total += l.amount;
        a.count += 1;
        agg.set(l.key, a);
      }
    const par = pareto([...agg.values()]);

    // ── Semana y proyección: gasto variable diario de los últimos 90 días (con días en 0).
    const todayMs = Date.parse(`${today}T12:00:00Z`);
    const days: string[] = [];
    for (let i = 90; i >= 1; i--)
      days.push(new Date(todayMs - i * DAY_MS).toISOString().slice(0, 10));
    const variableByDay = new Map<string, number>();
    for (const l of forStats(all))
      if (!isFixed(l) && l.day >= days[0] && l.day < today)
        variableByDay.set(l.day, (variableByDay.get(l.day) ?? 0) + l.amount);
    const daily = days.map((d) => variableByDay.get(d) ?? 0);
    const weekday = WEEKDAYS.map((label, wd) => {
      const vals = days
        .filter((d) => new Date(`${d}T12:00:00Z`).getUTCDay() === wd)
        .map((d) => variableByDay.get(d) ?? 0);
      return { weekday: wd, label, average: money(mean(vals)) };
    });

    const [cy, cmo] = cm.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(cy, cmo, 0)).getUTCDate();
    const todayDay = Number(today.slice(8, 10));
    const currentLines = monthLines(cm);
    const seenNow = new Set(currentLines.map((l) => l.key));
    const pendingFixed = [...fixedKeys]
      .filter((k) => !seenNow.has(k))
      .reduce((a, k) => a + mean(fixedAmounts.get(k) ?? []), 0);
    const spentSoFar = sumOf(currentLines);
    const projection = projectMonth({
      spentSoFar,
      remainingDays: daysInMonth - todayDay,
      dailyVariable: daily,
      pendingFixed,
    });
    const projectedIncome = Math.max(income.get(cm) ?? 0, avgIncome3);

    const uncategorized = sumOf(
      last3
        .flatMap((x) => monthLines(x.month))
        .filter((l) => l.group === 'sin_clasificar'),
    );

    return {
      generatedAt: new Date().toISOString(),
      currency: 'ARS',
      currentMonth: cm,
      referenceMonth: ref,
      months,
      dataQuality: {
        monthsWithData: withData.length,
        excludedEntries: excluded.size,
        uncategorizedPct: pct(
          uncategorized,
          last3.reduce((a, x) => a + x.expenses, 0),
        ),
        note:
          withData.length < 3
            ? 'Con menos de 3 meses cargados, las tendencias y desvíos son orientativos.'
            : null,
      },
      macro: {
        available: macro.available,
        stale: macro.stale,
        source: macro.source,
        lastInflationMonth: macro.lastInflationMonth,
        estimatedInflationMonths: macro.available ? estimatedMonths : [],
        realBaseMonth: cm,
      },
      kpis: {
        savingsRate3mPct: rate(last3),
        savingsRatePrev3mPct: rate(prev3),
        avgIncome3m: money(avgIncome3),
        avgExpense3m: money(avgExpense3),
        avgExpenseReal3m: realNow !== null ? money(realNow) : null,
        realExpenseChangePct:
          realNow !== null && realBefore
            ? pct(realNow - realBefore, realBefore)
            : null,
        avgExpenseUsd3m:
          avg(last3, (x) => x.expensesUsd) !== null
            ? money(avg(last3, (x) => x.expensesUsd)!)
            : null,
        fixedToIncomePct:
          avgIncome3 > 0
            ? pct(avg(last3, (x) => x.fixed) ?? 0, avgIncome3)
            : null,
        discretionarySharePct:
          avgExpense3 > 0
            ? pct(avg(last3, (x) => x.groups.discrecional) ?? 0, avgExpense3)
            : null,
        cardSharePct:
          avgExpense3 > 0
            ? pct(avg(last3, (x) => x.onCards) ?? 0, avgExpense3)
            : null,
      },
      emergencyFund: {
        liquid: money(liquid),
        essentialMonthly: money(essentialMonthly),
        months:
          essentialMonthly > 0
            ? Math.round((liquid / essentialMonthly) * 10) / 10
            : null,
        unconvertedAccounts: unconverted,
      },
      monthly: monthly.map((x) => ({
        month: x.month,
        income: money(x.income),
        expenses: money(x.expenses),
        net: money(x.net),
        savingsRatePct: x.savingsRatePct,
        expensesReal: x.expensesReal !== null ? money(x.expensesReal) : null,
        expensesUsd: x.expensesUsd !== null ? money(x.expensesUsd) : null,
        usdMep: x.usdMep,
        inflationPct: x.inflationPct,
        fixed: money(x.fixed),
        onCards: money(x.onCards),
        groups: Object.fromEntries(
          Object.entries(x.groups).map(([k, v]) => [k, money(v)]),
        ),
      })),
      categories,
      concentration: {
        window: { from: window3[0], to: window3[2] },
        total: money(par.total),
        totalItems: par.totalItems,
        top: par.top.slice(0, 12).map((t) => ({
          label: t.label,
          categoryName: t.categoryName,
          total: money(t.total),
          count: t.count,
          fixed: t.fixed,
          cumulativePct: t.cumulativePct,
        })),
      },
      fixedExpenses: [...fixedKeys]
        .map((k) => {
          const amounts = fixedAmounts.get(k) ?? [];
          const lastLabel =
            [...all].reverse().find((l) => l.key === k)?.label ?? k;
          return {
            label: lastLabel,
            average: money(mean(amounts)),
            months: amounts.length,
            paidThisMonth: seenNow.has(k),
          };
        })
        .sort((a, b) => Number(b.average) - Number(a.average)),
      weekday,
      projection: {
        month: cm,
        daysElapsed: todayDay,
        daysInMonth,
        spentSoFar: money(spentSoFar),
        pendingFixed: money(pendingFixed),
        p10: money(projection.p10),
        p50: money(projection.p50),
        p90: money(projection.p90),
        expectedIncome: money(projectedIncome),
        basis:
          'Lo gastado + gasto variable diario típico (últimos 90 días) × días que faltan + fijos que todavía no pagaste. Rango del 80 %.',
      },
    };
  }

  /** Resumen compacto para el copiloto. */
  async forAi(userId: string) {
    const o = await this.overview(userId, 12);
    return {
      referenceMonth: o.referenceMonth,
      dataQuality: o.dataQuality,
      macro: {
        available: o.macro.available,
        lastInflationMonth: o.macro.lastInflationMonth,
      },
      kpis: o.kpis,
      emergencyFund: o.emergencyFund,
      projection: o.projection,
      topCategoryChanges: o.categories.slice(0, 6).map((c) => ({
        name: c.name,
        total: c.total,
        baseline: c.baseline,
        deltaPct: c.deltaPct,
        countEffect: c.countEffect,
        ticketEffect: c.ticketEffect,
        significance: c.significance,
      })),
      concentrationTop: o.concentration.top.slice(0, 5),
      fixedExpenses: o.fixedExpenses.slice(0, 8),
      monthly: o.monthly.map((m) => ({
        month: m.month,
        income: m.income,
        expenses: m.expenses,
        expensesReal: m.expensesReal,
        expensesUsd: m.expensesUsd,
        savingsRatePct: m.savingsRatePct,
      })),
    };
  }
}
