import {
  decomposeChange,
  inflationFactors,
  pareto,
  projectMonth,
  recurringKey,
  significance,
} from './analysis.math';

describe('inflationFactors', () => {
  it('lleva pesos de meses viejos a pesos del mes de referencia', () => {
    const inf = new Map([
      ['2026-09', 2],
      ['2026-10', 3],
    ]);
    const { factors, estimatedMonths } = inflationFactors(
      ['2026-08', '2026-09', '2026-10'],
      '2026-10',
      inf,
    );
    expect(factors.get('2026-10')).toBe(1);
    expect(factors.get('2026-09')).toBeCloseTo(1.03, 10);
    expect(factors.get('2026-08')).toBeCloseTo(1.02 * 1.03, 10);
    expect(estimatedMonths).toEqual([]);
  });
  it('meses sin IPC publicado usan el último dato y se marcan como estimados', () => {
    const { factors, estimatedMonths } = inflationFactors(
      ['2026-10'],
      '2026-11',
      new Map([['2026-10', 2.2]]),
    );
    expect(factors.get('2026-10')).toBeCloseTo(1.022, 10);
    expect(estimatedMonths).toEqual(['2026-11']);
  });
});

describe('decomposeChange', () => {
  it('cantidad + ticket suman exactamente la variación', () => {
    const base = { count: 10, total: 100_000 }; // ticket 10.000
    const now = { count: 12, total: 150_000 }; // ticket 12.500
    const d = decomposeChange(base, now);
    expect(d.countEffect).toBe(20_000);
    expect(d.ticketEffect).toBe(30_000);
    expect(d.countEffect + d.ticketEffect).toBe(now.total - base.total);
  });
  it('categoría nueva: todo es efecto cantidad... de ticket base 0', () => {
    const d = decomposeChange(
      { count: 0, total: 0 },
      { count: 2, total: 5000 },
    );
    expect(d.countEffect + d.ticketEffect).toBe(5000);
  });
});

describe('significance', () => {
  it('sin 3 meses de historia no opina', () => {
    expect(significance([1, 2], 10).level).toBe('sin_datos');
  });
  it('un salto grande es "alta"; uno chico, "normal"', () => {
    const hist = [100, 105, 95, 102, 98];
    expect(significance(hist, 200).level).toBe('alta');
    expect(significance(hist, 103).level).toBe('normal');
  });
});

describe('pareto', () => {
  it('devuelve los ítems que explican el 80 %', () => {
    const r = pareto([
      { name: 'a', total: 50 },
      { name: 'b', total: 30 },
      { name: 'c', total: 15 },
      { name: 'd', total: 5 },
    ]);
    expect(r.top.map((x) => x.name)).toEqual(['a', 'b']);
    expect(r.top.at(-1)!.cumulativePct).toBe(80);
    expect(r.totalItems).toBe(4);
  });
});

describe('projectMonth', () => {
  it('sin variabilidad el rango colapsa al valor central', () => {
    const p = projectMonth({
      spentSoFar: 1000,
      remainingDays: 10,
      dailyVariable: [50, 50, 50],
      pendingFixed: 200,
    });
    expect(p).toEqual({ p10: 1700, p50: 1700, p90: 1700 });
  });
  it('p10 nunca baja de lo ya gastado + fijos pendientes', () => {
    const p = projectMonth({
      spentSoFar: 1000,
      remainingDays: 20,
      dailyVariable: [0, 0, 500, 0, 0, 900],
      pendingFixed: 0,
    });
    expect(p.p10).toBeGreaterThanOrEqual(1000);
    expect(p.p90).toBeGreaterThan(p.p50);
  });
});

describe('recurringKey', () => {
  it('ignora números, acentos y mayúsculas', () => {
    expect(recurringKey('Netflix 11/2026')).toBe(
      recurringKey('NETFLIX  10/2026'),
    );
    expect(recurringKey('Pagó Edenor')).toBe('pago edenor');
  });
});
