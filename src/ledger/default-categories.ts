import { CategoryKind } from '@prisma/client';

/**
 * Categorías iniciales de cada usuario. Los `slug` de gasto coinciden con las
 * claves que ya usa el frontend (`src/lib/categories.ts`) y el modelo de ML,
 * así los gastos legacy se mapean sin pérdida.
 */
export const UNCATEGORIZED = 'UNCATEGORIZED';
export const FEES = 'FEES';
/** Intereses de compras en cuotas con recargo (CFT): costo financiero, no consumo. */
export const INTEREST = 'INTERESES';

const expense = (slug: string, name: string, color: string, icon: string) => ({
  kind: CategoryKind.EXPENSE,
  slug,
  name,
  color,
  icon,
});
const income = (slug: string, name: string, color: string, icon: string) => ({
  kind: CategoryKind.INCOME,
  slug,
  name,
  color,
  icon,
});

export const DEFAULT_CATEGORIES = [
  expense('COMIDA', 'Comida', '#f59e0b', 'utensils'),
  expense('ALMACEN', 'Almacén', '#b88225', 'store'),
  expense('LIMPIEZA', 'Limpieza', '#14b8a6', 'spray-can'),
  expense('UBER', 'Uber', '#eab308', 'car'),
  expense('COLECTIVO', 'Colectivo', '#3b82f6', 'bus'),
  expense('ENTRETENIMIENTO', 'Ocio', '#ec4899', 'gamepad-2'),
  expense('SUSCRIPCIONES', 'Suscripciones', '#06b6d4', 'repeat'),
  expense('SALUD', 'Salud', '#ef4444', 'heart-pulse'),
  expense('MASCOTAS', 'Mascotas', '#84cc16', 'paw-print'),
  expense('EDUCACION', 'Educación', '#10b981', 'book-open'),
  expense('HOGAR', 'Hogar', '#f97316', 'home'),
  expense('SERVICIOS', 'Servicios', '#0ea5e9', 'plug'),
  expense('TECNOLOGIA', 'Tecnología', '#8b5cf6', 'cpu'),
  expense('ROPA', 'Ropa', '#a855f7', 'shirt'),
  expense(FEES, 'Comisiones', '#64748b', 'receipt'),
  expense(INTEREST, 'Intereses y financiación', '#be123c', 'percent'),
  expense('OTROS', 'Otros', '#6b7280', 'package'),
  // Compra sin desglose conocido: NO es "Otros"; queda marcada para revisar.
  expense(UNCATEGORIZED, 'Sin clasificar', '#9ca3af', 'help-circle'),
  income('SUELDO', 'Sueldo', '#22c55e', 'wallet'),
  income('FREELANCE', 'Freelance', '#16a34a', 'code-2'),
  income('BONO', 'Bono', '#65a30d', 'star'),
  income('OTROS', 'Otros ingresos', '#4d7c0f', 'plus-circle'),
];
