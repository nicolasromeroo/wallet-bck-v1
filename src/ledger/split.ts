import { Decimal, MONEY_SCALE, ZERO, sum } from './money';

export interface SplitLineInput {
  /** Importe fijo de la línea. */
  amount?: Decimal;
  /** Porcentaje del total (0 < p ≤ 100). */
  percentage?: Decimal;
  /** La línea recibe lo que falte asignar. Como máximo una por compra. */
  remainder?: boolean;
}

export class SplitError extends Error {
  constructor(
    readonly code:
      | 'EMPTY'
      | 'AMBIGUOUS_LINE'
      | 'MULTIPLE_REMAINDER'
      | 'NON_POSITIVE_LINE'
      | 'TOTAL_MISMATCH'
      | 'OVER_ALLOCATED',
    message: string,
    readonly details: Record<string, string> = {},
  ) {
    super(message);
  }
}

const CENT = new Decimal(1).dividedBy(10 ** MONEY_SCALE);

/**
 * Resuelve las líneas de una compra dividida a importes exactos en centavos.
 *
 * Reglas:
 * - Cada línea define exactamente uno de: amount, percentage o remainder.
 * - Los porcentajes se redondean a centavos con el método del mayor resto, así
 *   que 3 × 33.3333% de $100 da 33.33 + 33.33 + 33.34 y no pierde un centavo.
 * - La línea `remainder` recibe total − Σ(resto).
 * - Sin línea `remainder`, Σ líneas debe ser exactamente el total.
 */
export function allocateSplit(
  total: Decimal,
  lines: SplitLineInput[],
): Decimal[] {
  if (lines.length === 0)
    throw new SplitError('EMPTY', 'La compra no tiene líneas.');
  if (total.lte(0)) {
    throw new SplitError('NON_POSITIVE_LINE', 'El total debe ser mayor a 0.');
  }

  lines.forEach((l, i) => {
    const defined = [
      l.amount !== undefined,
      l.percentage !== undefined,
      !!l.remainder,
    ].filter(Boolean).length;
    if (defined !== 1) {
      throw new SplitError(
        'AMBIGUOUS_LINE',
        `La línea ${i + 1} debe tener exactamente uno de: importe, porcentaje o "resto".`,
      );
    }
  });

  const remainderIdx = lines
    .map((l, i) => (l.remainder ? i : -1))
    .filter((i) => i >= 0);
  if (remainderIdx.length > 1) {
    throw new SplitError(
      'MULTIPLE_REMAINDER',
      'Solo una línea puede recibir el resto.',
    );
  }

  const result: (Decimal | null)[] = lines.map((l) =>
    l.amount ? l.amount : null,
  );

  // Porcentajes: floor a centavos y luego reparto de centavos sobrantes por mayor resto.
  const pctIdx = lines
    .map((l, i) => (l.percentage !== undefined ? i : -1))
    .filter((i) => i >= 0);
  if (pctIdx.length > 0) {
    const exact = pctIdx.map((i) =>
      total.times(lines[i].percentage!).dividedBy(100),
    );
    const floored = exact.map((e) =>
      e.toDecimalPlaces(MONEY_SCALE, Decimal.ROUND_DOWN),
    );
    const target = sum(exact).toDecimalPlaces(
      MONEY_SCALE,
      Decimal.ROUND_HALF_UP,
    );
    let leftoverCents = target.minus(sum(floored)).dividedBy(CENT).toNumber();
    const order = exact
      .map((e, k) => ({ k, frac: e.minus(floored[k]) }))
      .sort((a, b) => b.frac.comparedTo(a.frac) || a.k - b.k);
    for (const { k } of order) {
      if (leftoverCents <= 0) break;
      floored[k] = floored[k].plus(CENT);
      leftoverCents--;
    }
    pctIdx.forEach((i, k) => (result[i] = floored[k]));
  }

  const assigned = sum(result.filter((r): r is Decimal => r !== null));

  if (remainderIdx.length === 1) {
    const rest = total.minus(assigned);
    if (rest.lte(0)) {
      throw new SplitError(
        'OVER_ALLOCATED',
        'Las líneas ya cubren el total; no queda resto.',
        {
          assigned: assigned.toFixed(MONEY_SCALE),
          total: total.toFixed(MONEY_SCALE),
        },
      );
    }
    result[remainderIdx[0]] = rest;
  }

  const amounts = result as Decimal[];
  amounts.forEach((a, i) => {
    if (a.lte(0)) {
      throw new SplitError(
        'NON_POSITIVE_LINE',
        `La línea ${i + 1} debe ser mayor a 0.`,
      );
    }
  });

  const finalSum = sum(amounts);
  if (!finalSum.eq(total)) {
    throw new SplitError(
      'TOTAL_MISMATCH',
      `Las líneas suman ${finalSum.toFixed(MONEY_SCALE)} y el total es ${total.toFixed(MONEY_SCALE)}.`,
      {
        assigned: finalSum.toFixed(MONEY_SCALE),
        pending: total.minus(finalSum).toFixed(MONEY_SCALE),
        total: total.toFixed(MONEY_SCALE),
      },
    );
  }
  return amounts;
}

export { ZERO };
