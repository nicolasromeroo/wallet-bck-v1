import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReportsService } from 'src/reports/reports.service';
import { AnomalyStatsService } from './anomaly-stats.service';
import { classifyByRules } from './category-rules';
import {
  AnomalyResult,
  AnomalyScanResult,
  ForecastResult,
  PredictionResult,
} from './stats.types';

/**
 * Reemplazo del antiguo módulo de ML con TensorFlow (archivado en
 * _archivo/tensorflow-ml). Mismas respuestas, sin redes neuronales:
 * - clasificación: reglas por palabras clave (la clasificación con IA real es AiService.classify);
 * - pronóstico del mes: ritmo diario real sobre el ledger;
 * - anomalías: estadística robusta (mediana + MAD) y repeticiones.
 */
@Injectable()
export class StatsService {
  constructor(
    private readonly reports: ReportsService,
    private readonly anomalies: AnomalyStatsService,
    private readonly prisma: PrismaService,
  ) {}

  classifyExpense(description: string): PredictionResult {
    return classifyByRules(description);
  }

  /** Proyección de fin de mes = gasto diario promedio del mes × días del mes (datos del ledger). */
  async forecastExpenses(userId: string): Promise<ForecastResult> {
    const s = await this.reports.monthSummary(userId);
    // Más días transcurridos ⇒ proyección más confiable (de 0,3 el día 1 a 0,95 al cierre).
    const elapsed = s.daysElapsed / s.daysInMonth;
    return {
      predictedExpense: Number(s.projectedMonthExpenses),
      dailyBurnRate: Number(s.dailyAverageExpense),
      confidence: Math.round((0.3 + 0.65 * elapsed) * 100) / 100,
    };
  }

  detectAnomalies(userId: string): Promise<AnomalyScanResult> {
    return this.anomalies.detectAnomalies(userId);
  }

  /**
   * Evalúa un gasto recién creado desde la pantalla legacy /gastos (lo usa
   * AutomationService para avisar al instante). Las anomalías se calculan sobre el
   * ledger: se busca el movimiento que refleja ese gasto.
   */
  async checkGastoAnomaly(
    userId: string,
    gastoId: string,
  ): Promise<AnomalyResult | null> {
    const entry = await this.prisma.journalEntry.findFirst({
      where: { userId, legacyGastoId: gastoId, voidedAt: null },
      select: { id: true },
    });
    if (!entry) return null;
    const scan = await this.anomalies.detectAnomalies(userId);
    return scan.anomalies.find((a) => a.gastoId === entry.id) ?? null;
  }
}
