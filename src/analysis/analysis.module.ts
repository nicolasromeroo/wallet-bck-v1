import { Module } from '@nestjs/common';
import { AccountsModule } from 'src/accounts/accounts.module';
import { MacroModule } from 'src/macro/macro.module';
import { ReportsModule } from 'src/reports/reports.module';
import { AnalysisController } from './analysis.controller';
import { AnalysisService } from './analysis.service';

/** Análisis financiero sobre el ledger (reemplaza al /analytics legacy). */
@Module({
  imports: [ReportsModule, AccountsModule, MacroModule],
  controllers: [AnalysisController],
  providers: [AnalysisService],
  exports: [AnalysisService],
})
export class AnalysisModule {}
