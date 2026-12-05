/**
 * Estadística pura del análisis financiero (sin base de datos). Importes en
 * números de pesos: acá se calculan razones y tendencias, no se registra dinero.
 */

export function addMonths(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export const mean = (xs: number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mu = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - mu) ** 2, 0) / (xs.length - 1));
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
export const pct = (part: number, total: number) =>
  total > 0 ? Math.round((part / total) * 1000) / 10 : null;

/**
 * Factor para llevar pesos del mes `m` a pesos del mes `ref` (inclusive la inflación
 * de los meses posteriores a `m` hasta `ref`). Meses sin dato de IPC (los más
 * recientes) usan el último dato conocido: se informa como estimación.
 */
export function inflationFactors(
  months: string[],
  ref: string,
  inflation: Map<string, number>,
): { factors: Map<string, number>; estimatedMonths: string[] } {
  const known = [...inflation.keys()].sort();
  const last = known.at(-1);
  const lastValue = last ? inflation.get(last)! : 0;
  const estimated = new Set<string>();
  const rate = (m: string) => {
    const v = inflation.get(m);
    if (v !== undefined) return v;
    estimated.add(m);
    return lastValue;
  };
  const factors = new Map<string, number>();
  for (const m of months) {
    let f = 1;
    for (let k = addMonths(m, 1); k <= ref; k = addMonths(k, 1))
      f *= 1 + rate(k) / 100;
    factors.set(m, f);
  }
  return { factors, estimatedMonths: [...estimated].sort() };
}

/**
 * Descomposición de la variación del gasto de una categoría entre una base
 * (promedio de meses anteriores) y el mes analizado:
 *   Δ = efecto cantidad (más/menos compras al ticket de antes)
 *     + efecto ticket (cada compra más cara/barata)
 * Suma exacta: (n1−n0)·t0 + (t1−t0)·n1 = n1·t1 − n0·t0.
 */
export function decomposeChange(
  base: { count: number; total: number },
  now: { count: number; total: number },
) {
  const t0 = base.count > 0 ? base.total / base.count : 0;
  const t1 = now.count > 0 ? now.total / now.count : 0;
  return {
    countEffect: (now.count - base.count) * t0,
    ticketEffect: (t1 - t0) * now.count,
    ticketBefore: t0,
    ticketNow: t1,
  };
}

/**
 * Qué tan inusual es el valor actual frente a su historia (z robusto con MAD).
 * Con menos de 3 meses de historia no hay base para decirlo.
 */
export function significance(
  history: number[],
  value: number,
): { z: number | null; level: 'alta' | 'media' | 'normal' | 'sin_datos' } {
  if (history.length < 3) return { z: null, level: 'sin_datos' };
  const med = median(history);
  const mad = median(history.map((x) => Math.abs(x - med)));
  // MAD 0 (meses iguales): se usa un 10 % de la mediana para no dividir por cero.
  const scale = mad > 0 ? mad / 0.6745 : Math.max(med * 0.1, 1);
  const z = Math.round(((value - med) / scale) * 10) / 10;
  const a = Math.abs(z);
  return { z, level: a >= 3 ? 'alta' : a >= 2 ? 'media' : 'normal' };
}

/** Cuántos ítems (los más grandes) explican el `share` del total (regla 80/20). */
export function pareto<T extends { total: number }>(items: T[], share = 0.8) {
  const sorted = [...items].sort((a, b) => b.total - a.total);
  const total = sorted.reduce((a, b) => a + b.total, 0);
  let acc = 0;
  const top: (T & { cumulativePct: number })[] = [];
  for (const it of sorted) {
    if (total <= 0) break;
    acc += it.total;
    top.push({ ...it, cumulativePct: Math.round((acc / total) * 1000) / 10 });
    if (acc / total >= share) break;
  }
  return { top, totalItems: sorted.length, total };
}

/**
 * Proyección del cierre de mes con rango: lo gastado + días restantes × gasto
 * diario variable típico + fijos todavía no pagados. El rango (p10–p90) sale
 * de la variabilidad diaria histórica (aprox. normal, suma de días independientes).
 */
export function projectMonth(opts: {
  spentSoFar: number;
  remainingDays: number;
  dailyVariable: number[];
  pendingFixed: number;
}) {
  const mu = mean(opts.dailyVariable);
  const sd = stdev(opts.dailyVariable);
  const base = opts.spentSoFar + opts.pendingFixed + mu * opts.remainingDays;
  const spread = 1.2816 * sd * Math.sqrt(Math.max(opts.remainingDays, 0));
  const floor = opts.spentSoFar + opts.pendingFixed;
  return {
    p10: round2(Math.max(floor, base - spread)),
    p50: round2(base),
    p90: round2(base + spread),
  };
}

/** Clave estable para agrupar compras recurrentes por descripción o comercio. */
export const recurringKey = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
