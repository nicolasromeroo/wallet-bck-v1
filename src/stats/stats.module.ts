import { Module } from '@nestjs/common';
import { ReportsModule } from 'src/reports/reports.module';
import { AnomalyStatsService } from './anomaly-stats.service';
import { StatsController } from './stats.controller';
import { StatsService } from './stats.service';

/** Pronóstico, anomalías y reglas de categoría con estadística (sin TensorFlow). */
@Module({
  imports: [ReportsModule],
  controllers: [StatsController],
  providers: [StatsService, AnomalyStatsService],
  exports: [StatsService],
})
export class StatsModule {}
