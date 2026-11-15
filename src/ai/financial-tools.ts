import { Injectable } from '@nestjs/common';
import { AccountsService } from 'src/accounts/accounts.service';
import { ReconciliationService } from 'src/reconciliation/reconciliation.service';
import { ReportsService } from 'src/reports/reports.service';
import { TransactionsService } from 'src/transactions/transactions.service';
import { ToolDefinition } from './llm.provider';

/**
 * Herramientas que el modelo puede invocar. Todas:
 * - son de SOLO LECTURA (la IA no escribe; cualquier alta la confirma el usuario en la UI);
 * - reciben el userId del token, nunca del modelo (aislamiento entre usuarios);
 * - validan y acotan sus argumentos;
 * - devuelven importes ya calculados de forma determinística (el modelo no hace cuentas).
 */
const MONTH = { type: 'string', description: 'Mes en formato YYYY-MM' };
const DATE = { type: 'string', description: 'Fecha YYYY-MM-DD' };

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_accounts',
      description:
        'Saldos actuales de cada cuenta (efectivo, bancos, billeteras, tarjetas) y patrimonio neto. Usala para "cuánto tengo", "dónde está mi plata", deudas de tarjeta.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_month_summary',
      description:
        'Resumen de un mes: ingresos, gastos, ahorro neto, tasa de ahorro, gasto diario promedio, proyección de fin de mes y top categorías con su promedio de los 3 meses previos.',
      parameters: { type: 'object', properties: { month: MONTH } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_cash_flow',
      description:
        'Ingresos, gastos, ahorro neto y tasa de ahorro mes por mes. Usala para tendencias, comparar meses y estimar cuánto se puede ahorrar.',
      parameters: {
        type: 'object',
        properties: {
          months: {
            type: 'integer',
            minimum: 1,
            maximum: 24,
            description: 'Cantidad de meses hacia atrás (incluye el actual)',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_spending_by_category',
      description:
        'Gasto por categoría en un mes con su variación contra el promedio de los 3 meses anteriores. Usala para "en qué gasto más", "qué aumentó".',
      parameters: { type: 'object', properties: { month: MONTH } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_transactions',
      description:
        'Busca movimientos (ingresos y gastos) por texto, categoría, cuenta o rango de fechas. Devuelve hasta 50, más recientes primero, y el total encontrado.',
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: 'Texto a buscar en descripción o comercio',
          },
          category: {
            type: 'string',
            description:
              'Slug o nombre de categoría (ej. COMIDA, Supermercado)',
          },
          account: { type: 'string', description: 'Nombre de cuenta' },
          kind: { type: 'string', enum: ['EXPENSE', 'INCOME'] },
          from: DATE,
          to: DATE,
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_recurring_expenses',
      description:
        'Gastos que se repiten en varios meses (suscripciones, servicios, alquiler) con promedio, último importe y variación del último pago.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_reconciliation_history',
      description:
        'Conciliaciones de cuentas: diferencias entre saldo de la app y saldo real, ajustes registrados y alertas de diferencias recurrentes.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

const TOOL_LABELS: Record<string, string> = {
  get_accounts: 'Consultando saldos de tus cuentas',
  get_month_summary: 'Calculando el resumen del mes',
  get_cash_flow: 'Analizando tu flujo de caja',
  get_spending_by_category: 'Revisando gastos por categoría',
  search_transactions: 'Buscando movimientos',
  get_recurring_expenses: 'Detectando gastos recurrentes',
  get_reconciliation_history: 'Revisando tus revisiones de saldo',
};

export const toolLabel = (name: string) =>
  TOOL_LABELS[name] ?? 'Consultando tus datos';

const MAX_RESULT_CHARS = 12_000;
const isDate = (s: unknown): s is string =>
  typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isMonth = (s: unknown): s is string =>
  typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const norm = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

@Injectable()
export class FinancialTools {
  constructor(
    private readonly accounts: AccountsService,
    private readonly transactions: TransactionsService,
    private readonly reports: ReportsService,
    private readonly reconciliation: ReconciliationService,
  ) {}

  /** Ejecuta una herramienta para el usuario. Nunca lanza: devuelve { error } para que el modelo lo vea. */
  async run(userId: string, name: string, rawArgs: string): Promise<string> {
    let args: Record<string, unknown> = {};
    try {
      args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    } catch {
      return JSON.stringify({ error: 'Argumentos inválidos (no es JSON).' });
    }
    try {
      const result = await this.dispatch(userId, name, args);
      const json = JSON.stringify(result);
      return json.length > MAX_RESULT_CHARS
        ? JSON.stringify({
            truncated: true,
            data: json.slice(0, MAX_RESULT_CHARS),
          })
        : json;
    } catch (e) {
      return JSON.stringify({
        error: `No se pudo ejecutar ${name}: ${(e as Error).message}`,
      });
    }
  }

  private async dispatch(
    userId: string,
    name: string,
    a: Record<string, unknown>,
  ) {
    switch (name) {
      case 'get_accounts': {
        const [accounts, summary] = await Promise.all([
          this.accounts.list(userId),
          this.accounts.summary(userId),
        ]);
        return {
          accounts: accounts.map((x) => ({
            name: x.name,
            type: x.type,
            currency: x.currency,
            balance: x.balance,
            debt: x.debt,
            institution: x.institution,
          })),
          totals: summary,
        };
      }
      case 'get_month_summary':
        return this.reports.monthSummary(
          userId,
          isMonth(a.month) ? a.month : undefined,
        );
      case 'get_cash_flow':
        return this.reports.cashFlow(userId, Number(a.months) || 6);
      case 'get_spending_by_category': {
        const month = isMonth(a.month) ? a.month : this.reports.currentMonth();
        return {
          month,
          categories: await this.reports.categoryTrend(userId, month),
        };
      }
      case 'search_transactions': {
        const limit = Math.min(Math.max(Number(a.limit) || 20, 1), 50);
        const lines = await this.transactions.lines(userId, {
          from: isDate(a.from) ? `${a.from}T00:00:00-03:00` : undefined,
          to: isDate(a.to) ? `${a.to}T23:59:59-03:00` : undefined,
        });
        const text = typeof a.text === 'string' ? norm(a.text) : '';
        const cat = typeof a.category === 'string' ? norm(a.category) : '';
        const acc = typeof a.account === 'string' ? norm(a.account) : '';
        const found = lines.filter(
          (l) =>
            (!a.kind || l.kind === a.kind) &&
            (!text ||
              norm(`${l.description} ${l.merchant ?? ''}`).includes(text)) &&
            (!cat ||
              norm(l.category?.slug ?? '') === cat ||
              norm(l.category?.name ?? '').includes(cat)) &&
            (!acc || norm(l.accountName ?? '').includes(acc)),
        );
        const total = found.reduce(
          (s, l) => s + Math.round(Number(l.amount) * 100),
          0,
        );
        return {
          matches: found.length,
          totalAmount: (total / 100).toFixed(2),
          items: found.slice(0, limit).map((l) => ({
            date: l.date.slice(0, 10),
            kind: l.kind,
            description: l.description,
            merchant: l.merchant,
            category: l.category?.name ?? 'Sin clasificar',
            account: l.accountName,
            amount: l.amount,
          })),
        };
      }
      case 'get_recurring_expenses':
        return this.reports.recurring(userId);
      case 'get_reconciliation_history': {
        const to = new Date();
        const from = new Date(to.getTime() - 180 * 86_400_000);
        const [history, unexplained] = await Promise.all([
          this.reconciliation.history(userId),
          this.reconciliation.unexplainedReport(
            userId,
            from.toISOString(),
            to.toISOString(),
          ),
        ]);
        return {
          lastReconciliations: history.slice(0, 15),
          unexplainedLast6Months: unexplained,
        };
      }
      default:
        throw new Error(`Herramienta desconocida: ${name}`);
    }
  }
}
