import { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { Matches } from 'class-validator';

/**
 * Aritmética monetaria exacta. Todo importe del dominio es `Decimal`; nunca `number`.
 * En la API los importes viajan como string ("25000.50") para no pasar por float.
 */
export const Decimal = Prisma.Decimal;
export type Decimal = Prisma.Decimal;

export const ZERO = new Decimal(0);

/** Precisión de presentación y de entrada (centavos). */
export const MONEY_SCALE = 2;

const MONEY_RE = /^-?\d{1,15}(\.\d{1,2})?$/;

export function money(value: Prisma.Decimal.Value): Decimal {
  return new Decimal(value);
}

export function sum(values: Decimal[]): Decimal {
  return values.reduce((acc, v) => acc.plus(v), ZERO);
}

/** Redondeo bancario estándar a centavos (half-up) para convertir floats legacy. */
export function roundCents(value: Prisma.Decimal.Value): Decimal {
  return new Decimal(value).toDecimalPlaces(MONEY_SCALE, Decimal.ROUND_HALF_UP);
}

/** Serialización estable para la API: siempre 2 decimales, como string. */
export function toApi(value: Decimal | null | undefined): string {
  return (value ?? ZERO).toFixed(MONEY_SCALE);
}

/**
 * Valida un importe de la API. Acepta string ("1234.5") o number (se convierte a
 * string antes de validar; con ≤ 2 decimales la conversión es exacta).
 */
export function IsMoney(opts: { allowNegative?: boolean } = {}) {
  const re = opts.allowNegative ? MONEY_RE : /^\d{1,15}(\.\d{1,2})?$/;
  return function (target: object, propertyKey: string) {
    Transform(numberToString)(target, propertyKey);
    Matches(re, {
      message: `${propertyKey} debe ser un importe con hasta 2 decimales${
        opts.allowNegative ? '' : ' y no negativo'
      } (ej. "25000.50")`,
    })(target, propertyKey);
  };
}

/** Para DTOs: un number JSON se convierte a string antes de validarlo como importe. */
export function numberToString({ value }: { value: unknown }): unknown {
  return typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : value;
}

/** Porcentaje con hasta 4 decimales, 0 < p ≤ 100. */
export const PERCENT_RE = /^\d{1,3}(\.\d{1,4})?$/;
