// ─── Categorías de gastos para clasificación ─────────────────────────────────
// IMPORTANTE: estas keys deben coincidir EXACTAMENTE con la fuente única del
// frontend (front-exp/src/lib/categories.ts).
export type ExpenseCategory =
  | 'COMIDA'
  | 'ALMACEN'
  | 'UBER'
  | 'COLECTIVO'
  | 'ENTRETENIMIENTO'
  | 'SUSCRIPCIONES'
  | 'SALUD'
  | 'MASCOTAS'
  | 'EDUCACION'
  | 'HOGAR'
  | 'SERVICIOS'
  | 'TECNOLOGIA'
  | 'ROPA'
  | 'OTROS';

export const CATEGORIES: ExpenseCategory[] = [
  'COMIDA',
  'ALMACEN',
  'UBER',
  'COLECTIVO',
  'ENTRETENIMIENTO',
  'SUSCRIPCIONES',
  'SALUD',
  'MASCOTAS',
  'EDUCACION',
  'HOGAR',
  'SERVICIOS',
  'TECNOLOGIA',
  'ROPA',
  'OTROS',
];

// ─── Estructuras de datos ML ──────────────────────────────────────────────────
export interface PredictionResult {
  categoria: ExpenseCategory;
  confidence: number;
  allProbabilities: Record<ExpenseCategory, number>;
  source: 'rules';
}

export interface ForecastResult {
  predictedExpense: number;
  dailyBurnRate: number;
  confidence: number;
}

// ─── Detección de anomalías (gastos inusuales) ───────────────────────────────

/** Nivel cualitativo de la anomalía, derivado del score. */
export type AnomalyLevel = 'normal' | 'inusual' | 'muy_inusual';

/**
 * Qué tipo de detector marcó el gasto:
 *  - monto:      estadística por categoría (monto atípico)
 *  - frecuencia: misma compra repetida muchas veces en poco tiempo
 */
export type AnomalyKind = 'monto' | 'frecuencia';

/** Rango esperado de gasto para una categoría, usado para explicar el resultado. */
export interface ExpectedRange {
  typical: number; // gasto "normal" (mediana) de la categoría
  min: number;
  max: number;
  count: number; // cuántos gastos respaldan la estadística
}

/** Resultado de evaluar un gasto puntual contra el patrón histórico del usuario. */
export interface AnomalyResult {
  /** id del movimiento del ledger (el nombre se conserva por compatibilidad con el frontend). */
  gastoId: string;
  descripcion: string;
  monto: number;
  categoria: string;
  fecha: string;
  score: number; // 0..1 — qué tan atípico es (1 = extremo)
  level: AnomalyLevel;
  kind: AnomalyKind; // qué detector lo marcó
  isAnomaly: boolean;
  reason: string; // explicación en lenguaje natural
  expected: ExpectedRange;
  occurrences?: number; // solo para kind 'frecuencia': cuántas veces en 7 días
  source: 'stats';
}

/** Resultado completo de un escaneo de anomalías sobre los gastos recientes. */
export interface AnomalyScanResult {
  anomalies: AnomalyResult[];
  scanned: number; // cuántos gastos se analizaron
  windowDays: number; // ventana temporal analizada
  source: 'stats';
  /** Línea base por categoría (para que el frontend explique el "normal"). */
  baseline: Record<string, ExpectedRange>;
  message?: string; // p.ej. "datos insuficientes"
}
