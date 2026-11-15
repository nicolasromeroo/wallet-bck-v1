import { money, sum } from './money';
import { SplitError, allocateSplit } from './split';

const d = (v: string) => money(v);
/** Matcher tipado: el error es un SplitError con ese código. */
const codeMatcher = (code: SplitError['code']) =>
  expect.objectContaining({ code }) as unknown as Error;
const str = (xs: { toFixed: (n: number) => string }[]) =>
  xs.map((x) => x.toFixed(2));

describe('allocateSplit', () => {
  it('importes fijos que suman exactamente el total', () => {
    const r = allocateSplit(d('25000'), [
      { amount: d('12000') },
      { amount: d('8000') },
      { amount: d('5000') },
    ]);
    expect(str(r)).toEqual(['12000.00', '8000.00', '5000.00']);
  });

  it('rechaza si no cuadra e informa asignado y pendiente', () => {
    try {
      allocateSplit(d('25000'), [
        { amount: d('12000') },
        { amount: d('8000') },
      ]);
      fail('debía lanzar');
    } catch (e) {
      expect(e).toBeInstanceOf(SplitError);
      expect((e as SplitError).code).toBe('TOTAL_MISMATCH');
      expect((e as SplitError).details).toMatchObject({
        assigned: '20000.00',
        pending: '5000.00',
      });
    }
  });

  it('la línea "resto" recibe lo pendiente', () => {
    const r = allocateSplit(d('25000'), [
      { amount: d('12000') },
      { amount: d('8000') },
      { remainder: true },
    ]);
    expect(str(r)).toEqual(['12000.00', '8000.00', '5000.00']);
  });

  it('porcentajes que no dividen exacto no pierden ni crean centavos', () => {
    const third = d('33.3333');
    const r = allocateSplit(d('100'), [
      { percentage: third },
      { percentage: third },
      { percentage: d('33.3334') },
    ]);
    expect(sum(r).toFixed(2)).toBe('100.00');
    expect(str(r).sort()).toEqual(['33.33', '33.33', '33.34']);
  });

  it('mezcla porcentaje + importe + resto', () => {
    const r = allocateSplit(d('1000'), [
      { percentage: d('50') },
      { amount: d('199.99') },
      { remainder: true },
    ]);
    expect(str(r)).toEqual(['500.00', '199.99', '300.01']);
  });

  it('nunca usa floating point: 0.1 + 0.2 = 0.3 exacto', () => {
    const r = allocateSplit(d('0.3'), [
      { amount: d('0.1') },
      { amount: d('0.2') },
    ]);
    expect(sum(r).eq(d('0.3'))).toBe(true);
  });

  it('rechaza más de una línea resto', () => {
    expect(() =>
      allocateSplit(d('10'), [{ remainder: true }, { remainder: true }]),
    ).toThrow(codeMatcher('MULTIPLE_REMAINDER'));
  });

  it('rechaza resto cuando ya no queda nada', () => {
    expect(() =>
      allocateSplit(d('10'), [{ amount: d('10') }, { remainder: true }]),
    ).toThrow(codeMatcher('OVER_ALLOCATED'));
  });

  it('rechaza líneas ambiguas (importe y porcentaje a la vez)', () => {
    expect(() =>
      allocateSplit(d('10'), [{ amount: d('5'), percentage: d('50') }]),
    ).toThrow(codeMatcher('AMBIGUOUS_LINE'));
  });

  it('rechaza líneas en cero', () => {
    expect(() =>
      allocateSplit(d('10'), [{ amount: d('10') }, { amount: d('0') }]),
    ).toThrow(codeMatcher('NON_POSITIVE_LINE'));
  });

  it('porcentajes que superan el 100% no cuadran', () => {
    expect(() =>
      allocateSplit(d('100'), [
        { percentage: d('60') },
        { percentage: d('50') },
      ]),
    ).toThrow(codeMatcher('TOTAL_MISMATCH'));
  });
});
