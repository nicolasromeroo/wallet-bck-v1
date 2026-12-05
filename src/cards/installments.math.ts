import { Decimal, ZERO, money } from 'src/ledger/money';

/**
 * Matemática pura de tarjetas y cuotas (sin base de datos): resumen en el que cae
 * una compra, cronograma de cuotas y costo financiero implícito. Todo en Decimal.
 */

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export const isMonth = (s: string) => MONTH_RE.test(s);

export function addMonths(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Diferencia en meses: monthDiff('2026-03', '2026-01') = 2. */
export function monthDiff(a: string, b: string): number {
  const [ya, ma] = a.split('-').map(Number);
  const [yb, mb] = b.split('-').map(Number);
  return (ya - yb) * 12 + (ma - mb);
}

/** Año, mes y día de una fecha en la zona horaria indicada. */
export function localParts(date: Date, timeZone: string) {
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(date)
    .split('-')
    .map(Number);
  return {
    year: y,
    month: m,
    day: d,
    ym: `${y}-${String(m).padStart(2, '0')}`,
  };
}

/** Si no se configuró la tarjeta: cierre a fin de mes y vencimiento el 10 del mes siguiente. */
export const DEFAULT_CLOSING_DAY = 31;
export const DEFAULT_DUE_DAY = 10;

/**
 * Mes de vencimiento (YYYY-MM) del resumen que incluye una compra.
 * - La compra entra en el resumen que cierra el primer `closingDay` ≥ día de compra.
 * - Ese resumen vence el `dueDay`: el mismo mes si dueDay > closingDay, si no el siguiente.
 * Ej.: cierre 25, vence 5 → compra del 20/11 vence en 12/2026; compra del 27/11 vence en 01/2027.
 */
export function statementDueMonth(
  purchaseDate: Date,
  timeZone: string,
  closingDay?: number | null,
  dueDay?: number | null,
): string {
  const closing = closingDay ?? DEFAULT_CLOSING_DAY;
  const due = dueDay ?? DEFAULT_DUE_DAY;
  const p = localParts(purchaseDate, timeZone);
  // Un cierre "31" en un mes de 30 días cierra el último día del mes.
  const lastDay = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
  const closingMonth =
    p.day <= Math.min(closing, lastDay) ? p.ym : addMonths(p.ym, 1);
  return due > closing ? closingMonth : addMonths(closingMonth, 1);
}

/** Fecha de vencimiento concreta (YYYY-MM-DD), ajustada a la cantidad de días del mes. */
export function dueDate(month: string, dueDay?: number | null): string {
  const [y, m] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const d = Math.min(dueDay ?? DEFAULT_DUE_DAY, lastDay);
  return `${month}-${String(d).padStart(2, '0')}`;
}

export interface ScheduledInstallment {
  number: number;
  dueMonth: string;
  amount: Decimal;
  principalPart: Decimal;
  interestPart: Decimal;
}

/** Reparte `total` en `n` partes de centavos; el resto de redondeo va a la primera (como los bancos). */
function splitCents(total: Decimal, n: number): Decimal[] {
  const cents = total.times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const base = cents.divToInt(n);
  const rest = cents.minus(base.times(n));
  return Array.from({ length: n }, (_, i) =>
    (i === 0 ? base.plus(rest) : base).div(100),
  );
}

/**
 * Cronograma de cuotas. `principal` = precio de contado; `total` = suma de las
 * cuotas (≥ principal). Cada cuota separa capital e interés de forma proporcional.
 */
export function buildSchedule(
  principal: Decimal,
  total: Decimal,
  count: number,
  firstDueMonth: string,
): ScheduledInstallment[] {
  if (!Number.isInteger(count) || count < 1 || count > 72)
    throw new RangeError('La cantidad de cuotas debe estar entre 1 y 72.');
  if (principal.lte(0)) throw new RangeError('El precio debe ser mayor a 0.');
  if (total.lt(principal))
    throw new RangeError('El total en cuotas no puede ser menor al precio.');
  if (!isMonth(firstDueMonth)) throw new RangeError('Mes inválido.');
  const amounts = splitCents(total, count);
  const principals = splitCents(principal, count);
  return amounts.map((amount, i) => ({
    number: i + 1,
    dueMonth: addMonths(firstDueMonth, i),
    amount,
    principalPart: principals[i],
    interestPart: amount.minus(principals[i]),
  }));
}

/**
 * Costo financiero implícito: tasa mensual r tal que
 *   precio = Σ cuota_k / (1+r)^k   (k = 1..n)
 * Se resuelve por bisección (la función es monótona en r). Devuelve null sin interés.
 * TEA = (1+r)^12 − 1. Es una aproximación del CFT (no incluye IVA ni sellos aparte).
 */
export function impliedRate(
  principal: Decimal,
  installments: Decimal[],
): { monthly: number; annualEffective: number } | null {
  const total = installments.reduce((s, x) => s.plus(x), ZERO);
  if (total.lte(principal) || installments.length === 0) return null;
  const p = principal.toNumber();
  const cs = installments.map((c) => c.toNumber());
  const pv = (r: number) =>
    cs.reduce((s, c, k) => s + c / Math.pow(1 + r, k + 1), 0);
  let lo = 0;
  let hi = 1; // 100% mensual: cota superior razonable
  if (pv(hi) > p) return { monthly: hi, annualEffective: Math.pow(2, 12) - 1 };
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (pv(mid) > p) lo = mid;
    else hi = mid;
  }
  const r = (lo + hi) / 2;
  return {
    monthly: Math.round(r * 1e6) / 1e6,
    annualEffective: Math.round((Math.pow(1 + r, 12) - 1) * 1e4) / 1e4,
  };
}

/**
 * Total financiado a partir de lo que el usuario sabe: el valor de cada cuota
 * (lo que figura en el resumen) o, si no, el total. Sin ninguno: sin interés.
 */
export function resolveTotal(
  principal: Decimal,
  count: number,
  opts: { installmentAmount?: string; totalAmount?: string },
): Decimal {
  if (opts.totalAmount) return money(opts.totalAmount);
  if (opts.installmentAmount) return money(opts.installmentAmount).times(count);
  return principal;
}
