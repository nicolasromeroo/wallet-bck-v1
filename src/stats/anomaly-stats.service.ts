import { Injectable, Logger } from '@nestjs/common';
import { DEFAULT_CATEGORIES } from 'src/ledger/default-categories';
import { Decimal } from 'src/ledger/money';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  AnomalyResult,
  AnomalyScanResult,
  AnomalyLevel,
  AnomalyKind,
  ExpectedRange,
} from './stats.types';

/** Nombre visible de las categorías por defecto (las propias se muestran por su slug o "Otras"). */
const CATEGORY_NAME = new Map(
  DEFAULT_CATEGORIES.filter((c) => c.kind === 'EXPENSE').map((c) => [
    c.slug,
    c.name,
  ]),
);
import {
  median,
  medianAbsoluteDeviation,
  normalizeText,
  robustZScore,
} from './stats.math';

/** Un gasto del ledger: el id es el del movimiento (JournalEntry). */
interface Gasto {
  id: string;
  descripcion: string;
  monto: number;
  fecha: Date;
  categoria: string | null;
}

/** Estadística robusta por categoría (la base de toda la explicación). */
interface CategoryStats extends ExpectedRange {
  mad: number;
}

const Z_ANOMALY = 3.5; // umbral clásico de outlier sobre z-score robusto
const MIN_GASTOS_TO_SCAN = 5;
const DEFAULT_WINDOW_DAYS = 180;
const MAX_ANOMALIES = 15;

/**
 * Detección de gastos inusuales con estadística robusta (mediana + MAD por
 * categoría) y repeticiones en poco tiempo. 100% explicable y funciona con
 * pocos datos. (El autoencoder de TensorFlow que había antes está archivado en
 * _archivo/tensorflow-ml: no mejoraba esto con el volumen de datos de una persona.)
 */
@Injectable()
export class AnomalyStatsService {
  private readonly logger = new Logger(AnomalyStatsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ─── Escaneo principal ─────────────────────────────────────────────────────
  async detectAnomalies(
    userId: string,
    windowDays = DEFAULT_WINDOW_DAYS,
  ): Promise<AnomalyScanResult> {
    const gastos = await this.expenses(userId, windowDays);

    const baseline = this.buildBaseline(gastos);
    const baselinePublic: Record<string, ExpectedRange> = {};
    for (const [cat, s] of Object.entries(baseline)) {
      baselinePublic[cat] = {
        typical: s.typical,
        min: s.min,
        max: s.max,
        count: s.count,
      };
    }

    if (gastos.length < MIN_GASTOS_TO_SCAN) {
      return {
        anomalies: [],
        scanned: gastos.length,
        windowDays,
        source: 'stats',
        baseline: baselinePublic,
        message: `Necesitás al menos ${MIN_GASTOS_TO_SCAN} gastos en los últimos ${windowDays} días para detectar patrones. Llevás ${gastos.length}.`,
      };
    }

    // Stats globales como respaldo para categorías con pocos datos.
    const globalStats = this.statsFor(gastos.map((g) => g.monto));

    const statsFor = (cat: string) =>
      baseline[cat] && baseline[cat].count >= 4 ? baseline[cat] : globalStats;

    const anomalies: AnomalyResult[] = [];
    const seen = new Set<string>();

    // ── Pasada 1: MONTO atípico (estadística, siempre disponible) ────────────
    for (const g of gastos) {
      const cat = this.normCat(g.categoria);
      const stats = statsFor(cat);
      const z = robustZScore(g.monto, stats.typical, stats.mad);
      const isHigh = g.monto > stats.typical;
      if (z >= Z_ANOMALY && isHigh) {
        const score = Math.min(0.99, z / 9);
        anomalies.push(
          this.buildResult(g, cat, stats, score, 'monto', 'stats'),
        );
        seen.add(g.id);
      }
    }

    // ── Pasada 2: FRECUENCIA (misma compra repetida en pocos días) ───────────
    anomalies.push(...this.detectFrequency(gastos, windowDays, statsFor));

    anomalies.sort((a, b) => b.score - a.score);

    return {
      anomalies: anomalies.slice(0, MAX_ANOMALIES),
      scanned: gastos.length,
      windowDays,
      source: 'stats',
      baseline: baselinePublic,
    };
  }

  /**
   * Detección por frecuencia: agrupa por descripción normalizada y marca las
   * compras que aparecen muchas veces en los últimos 7 días respecto a lo
   * habitual en la ventana. No es por monto: es por repetición.
   */
  private detectFrequency(
    gastos: Gasto[],
    windowDays: number,
    statsFor: (cat: string) => CategoryStats,
  ): AnomalyResult[] {
    const weeks = Math.max(windowDays / 7, 1);
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const groups = new Map<string, Gasto[]>();
    for (const g of gastos) {
      const key = normalizeText(g.descripcion) || '(sin descripción)';
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(g);
    }

    const out: AnomalyResult[] = [];
    for (const list of groups.values()) {
      if (list.length < 3) continue; // sin algo de historial no hay "habitual"
      const last7 = list.filter((g) => g.fecha.getTime() >= sevenDaysAgo);
      if (last7.length < 3) continue;

      const weeklyAvg = list.length / weeks;
      const ratio = last7.length / Math.max(weeklyAvg, 1);
      if (ratio < 2) continue; // al menos el doble de lo habitual

      const rep = last7.reduce((a, b) => (a.fecha > b.fecha ? a : b));
      const cat = this.normCat(rep.categoria);
      const total = last7.reduce((a, b) => a + b.monto, 0);
      const score = Math.min(0.99, 0.5 + (ratio - 2) / 6);

      out.push({
        gastoId: `freq:${normalizeText(rep.descripcion)}`,
        descripcion: rep.descripcion,
        monto: total,
        categoria: cat,
        fecha: rep.fecha.toISOString(),
        score,
        level: ratio >= 3 ? 'muy_inusual' : 'inusual',
        kind: 'frecuencia',
        isAnomaly: true,
        reason: `Compraste en "${rep.descripcion}" ${last7.length} veces en los últimos 7 días ($${this.fmt(total)} en total) — más seguido que lo habitual.`,
        expected: this.toRange(statsFor(cat)),
        occurrences: last7.length,
        source: 'stats',
      });
    }
    return out;
  }

  // ─── Entrenamiento del autoencoder ──────────────────────────────────────────
  // ─── Helpers ────────────────────────────────────────────────────────────────

  /** Calcula la estadística robusta de cada categoría a partir de los gastos. */
  private buildBaseline(gastos: Gasto[]): Record<string, CategoryStats> {
    const byCat: Record<string, number[]> = {};
    for (const g of gastos) {
      const cat = this.normCat(g.categoria);
      (byCat[cat] ??= []).push(g.monto);
    }
    const out: Record<string, CategoryStats> = {};
    for (const [cat, montos] of Object.entries(byCat)) {
      out[cat] = this.statsFor(montos);
    }
    return out;
  }

  private statsFor(montos: number[]): CategoryStats {
    const med = median(montos);
    let mad = medianAbsoluteDeviation(montos, med);
    // Si todos los valores son casi iguales, MAD≈0: usamos un piso razonable
    // para no dividir por cero ni marcar todo como anómalo.
    if (mad <= 0) mad = Math.max(med * 0.2, 1);
    return {
      typical: med,
      mad,
      min: montos.length ? Math.min(...montos) : 0,
      max: montos.length ? Math.max(...montos) : 0,
      count: montos.length,
    };
  }

  private buildResult(
    g: Gasto,
    cat: string,
    stats: CategoryStats,
    score: number,
    kind: AnomalyKind,
    source: 'stats',
  ): AnomalyResult {
    const level: AnomalyLevel = score >= 0.7 ? 'muy_inusual' : 'inusual';
    const ratio = stats.typical > 0 ? g.monto / stats.typical : 0;
    const catLabel = this.label(cat);

    let reason: string;
    if (ratio >= 1.2) {
      reason = `Tu gasto típico en ${catLabel} ronda $${this.fmt(stats.typical)}. Este de $${this.fmt(g.monto)} es ${ratio.toFixed(1)}× mayor.`;
    } else {
      reason = `Este gasto de $${this.fmt(g.monto)} se aparta del patrón habitual de ${catLabel} (típico ~$${this.fmt(stats.typical)}).`;
    }

    return {
      gastoId: g.id,
      descripcion: g.descripcion,
      monto: g.monto,
      categoria: cat,
      fecha: g.fecha.toISOString(),
      score,
      level,
      kind,
      isAnomaly: true,
      reason,
      expected: this.toRange(stats),
      source,
    };
  }

  private toRange(stats: CategoryStats): ExpectedRange {
    return {
      typical: stats.typical,
      min: stats.min,
      max: stats.max,
      count: stats.count,
    };
  }

  /**
   * Gastos del ledger en la ventana: un registro por movimiento, con su categoría
   * principal (la de mayor importe). Sin anulados, y sin los que el usuario explicó
   * como extraordinarios en la Bitácora (ya sabe por qué fueron raros).
   */
  private async expenses(userId: string, windowDays: number): Promise<Gasto[]> {
    const since = new Date(Date.now() - windowDays * 86_400_000);
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        descripcion: string;
        fecha: Date;
        monto: Decimal;
        categoria: string | null;
      }[]
    >`
      SELECT e.id, e.description AS descripcion, e.date AS fecha,
             SUM(p.amount) AS monto,
             (array_agg(c.slug ORDER BY p.amount DESC))[1] AS categoria
      FROM "JournalEntry" e
      JOIN "Posting" p ON p."entryId" = e.id
      JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
      LEFT JOIN "Category" c ON c.id = p."categoryId"
      WHERE e."userId" = ${userId} AND e.type = 'EXPENSE' AND e."voidedAt" IS NULL
        AND la."systemCode" = 'EXPENSES' AND p.currency = 'ARS'
        AND e.date >= ${since}
        AND NOT EXISTS (
          SELECT 1 FROM "Note" n
          WHERE n."userId" = ${userId} AND n."excludeFromStats" = true
            AND n."entityType" = 'ENTRY' AND n."entityId" = e.id)
      GROUP BY e.id
      ORDER BY e.date DESC`;
    return rows.map((r) => ({
      id: r.id,
      descripcion: r.descripcion,
      fecha: r.fecha,
      monto: new Decimal(r.monto).toNumber(),
      categoria: r.categoria,
    }));
  }

  private normCat(categoria: string | null): string {
    return categoria && categoria !== 'UNCATEGORIZED'
      ? categoria.toUpperCase()
      : 'OTROS';
  }

  private label(cat: string): string {
    return (
      CATEGORY_NAME.get(cat) ?? cat.charAt(0) + cat.slice(1).toLowerCase()
    ).toLowerCase();
  }

  private fmt(n: number): string {
    return new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 }).format(
      n,
    );
  }
}
