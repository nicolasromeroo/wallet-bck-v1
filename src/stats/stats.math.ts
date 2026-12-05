/** Estadística robusta (mediana + MAD) y normalización de texto. Sin dependencias. */

/** Normaliza texto: minúsculas, trim, sin caracteres especiales */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-záéíóúüñ\s0-9]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Mediana de un arreglo (robusta a outliers, a diferencia del promedio). */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * MAD — Median Absolute Deviation: la mediana de las distancias a la mediana.
 * Es la versión "robusta" del desvío estándar: un único gasto extremo no la
 * infla, así que sirve para detectar justamente ese gasto extremo.
 */
export function medianAbsoluteDeviation(
  values: number[],
  med?: number,
): number {
  if (values.length === 0) return 0;
  const m = med ?? median(values);
  const deviations = values.map((v) => Math.abs(v - m));
  return median(deviations);
}

/**
 * Z-score robusto basado en mediana y MAD.
 * El factor 0.6745 hace que, para datos normales, esta escala coincida con la
 * del desvío estándar clásico (regla empírica: |z| > 3.5 ≈ outlier claro).
 */
export function robustZScore(value: number, med: number, mad: number): number {
  if (mad <= 0) return 0;
  return (0.6745 * (value - med)) / mad;
}
