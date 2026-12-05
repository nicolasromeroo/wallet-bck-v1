import { Module } from '@nestjs/common';
import { AccountsModule } from 'src/accounts/accounts.module';
import { AnalysisModule } from 'src/analysis/analysis.module';
import { CardsModule } from 'src/cards/cards.module';
import { NotesModule } from 'src/notes/notes.module';
import { ReconciliationModule } from 'src/reconciliation/reconciliation.module';
import { ReportsModule } from 'src/reports/reports.module';
import { TransactionsModule } from 'src/transactions/transactions.module';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { FinancialTools } from './financial-tools';
import { LlmProvider, OpenAiCompatibleProvider } from './llm.provider';

/**
 * Módulo de IA desacoplado del dominio: consume servicios financieros de solo
 * lectura a través de FinancialTools. El proveedor se inyecta por la clase
 * abstracta LlmProvider (en tests se reemplaza por uno falso).
 */
@Module({
  imports: [
    AccountsModule,
    TransactionsModule,
    ReportsModule,
    ReconciliationModule,
    CardsModule,
    AnalysisModule,
    NotesModule,
  ],
  controllers: [AiController],
  providers: [
    AiService,
    FinancialTools,
    { provide: LlmProvider, useClass: OpenAiCompatibleProvider },
  ],
})
export class AiModule {}
