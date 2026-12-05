import { money, sum } from 'src/ledger/money';
import {
  addMonths,
  buildSchedule,
  dueDate,
  impliedRate,
  resolveTotal,
  statementDueMonth,
} from './installments.math';

const TZ = 'America/Argentina/Buenos_Aires';
/** Mediodía en Buenos Aires de ese día (evita ambigüedades de zona horaria). */
const ar = (iso: string) => new Date(`${iso}T12:00:00-03:00`);

describe('statementDueMonth', () => {
  it('cierre 25 / vence 5: antes del cierre vence el mes siguiente', () => {
    expect(statementDueMonth(ar('2026-11-20'), TZ, 25, 5)).toBe('2026-12');
  });
  it('cierre 25 / vence 5: el día del cierre todavía entra', () => {
    expect(statementDueMonth(ar('2026-11-25'), TZ, 25, 5)).toBe('2026-12');
  });
  it('cierre 25 / vence 5: después del cierre pasa al otro resumen', () => {
    expect(statementDueMonth(ar('2026-11-26'), TZ, 25, 5)).toBe('2027-01');
  });
  it('vencimiento posterior al cierre en el mismo mes', () => {
    // cierra el 3, vence el 15 del mismo mes
    expect(statementDueMonth(ar('2026-11-02'), TZ, 3, 15)).toBe('2026-11');
    expect(statementDueMonth(ar('2026-11-04'), TZ, 3, 15)).toBe('2026-12');
  });
  it('cierre 31 en un mes de 30 días cierra el último día', () => {
    expect(statementDueMonth(ar('2026-11-30'), TZ, 31, 10)).toBe('2026-12');
  });
  it('sin configurar: cierre fin de mes, vence el mes siguiente', () => {
    expect(statementDueMonth(ar('2026-11-30'), TZ, null, null)).toBe('2026-12');
  });
  it('usa la fecha local: 23:30 del 25 en Buenos Aires sigue siendo el 25', () => {
    // 2026-11-26T02:30Z = 25/11 23:30 en Argentina
    expect(statementDueMonth(new Date('2026-11-26T02:30:00Z'), TZ, 25, 5)).toBe(
      '2026-12',
    );
  });
});

describe('dueDate / addMonths', () => {
  it('ajusta el día a la cantidad de días del mes', () => {
    expect(dueDate('2027-02', 31)).toBe('2027-02-28');
    expect(dueDate('2026-12', 5)).toBe('2026-12-05');
  });
  it('cruza el año', () => {
    expect(addMonths('2026-11', 3)).toBe('2027-02');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
  });
});

describe('buildSchedule', () => {
  it('sin interés: reparte exacto y el redondeo va a la primera cuota', () => {
    const s = buildSchedule(money('100000'), money('100000'), 3, '2026-12');
    expect(s.map((x) => x.amount.toFixed(2))).toEqual([
      '33333.34',
      '33333.33',
      '33333.33',
    ]);
    expect(sum(s.map((x) => x.amount)).toFixed(2)).toBe('100000.00');
    expect(s.every((x) => x.interestPart.isZero())).toBe(true);
    expect(s.map((x) => x.dueMonth)).toEqual(['2026-12', '2027-01', '2027-02']);
  });

  it('con interés: capital + interés = cuota, y suman el total', () => {
    const s = buildSchedule(money('120000'), money('150000'), 6, '2026-12');
    expect(s.map((x) => x.amount.toFixed(2))).toEqual(
      Array(6).fill('25000.00'),
    );
    expect(sum(s.map((x) => x.principalPart)).toFixed(2)).toBe('120000.00');
    expect(sum(s.map((x) => x.interestPart)).toFixed(2)).toBe('30000.00');
    for (const x of s)
      expect(x.principalPart.plus(x.interestPart).eq(x.amount)).toBe(true);
  });

  it('rechaza total menor al precio y cantidades inválidas', () => {
    expect(() =>
      buildSchedule(money('100'), money('90'), 3, '2026-12'),
    ).toThrow();
    expect(() =>
      buildSchedule(money('100'), money('100'), 0, '2026-12'),
    ).toThrow();
    expect(() =>
      buildSchedule(money('100'), money('100'), 73, '2026-12'),
    ).toThrow();
  });
});

describe('resolveTotal', () => {
  it('valor de cuota × cantidad', () => {
    expect(
      resolveTotal(money('100000'), 6, { installmentAmount: '21500' }).toFixed(
        2,
      ),
    ).toBe('129000.00');
  });
  it('sin datos de interés: igual al precio', () => {
    expect(resolveTotal(money('100000'), 6, {}).toFixed(2)).toBe('100000.00');
  });
});

describe('impliedRate', () => {
  it('sin interés devuelve null', () => {
    expect(impliedRate(money('1200'), Array(12).fill(money('100')))).toBeNull();
  });
  it('recupera la tasa de una cuota francesa conocida (5% mensual)', () => {
    // Cuota francesa: P · r / (1 − (1+r)^−n), con P=100.000, r=5%, n=12 → 11.282,54
    const r = impliedRate(money('100000'), Array(12).fill(money('11282.54')));
    expect(r!.monthly).toBeCloseTo(0.05, 4);
    expect(r!.annualEffective).toBeCloseTo(Math.pow(1.05, 12) - 1, 3);
  });
});
