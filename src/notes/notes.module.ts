import { Module } from '@nestjs/common';
import { AnalysisModule } from 'src/analysis/analysis.module';
import { ReportsModule } from 'src/reports/reports.module';
import { NotesController } from './notes.controller';
import { NotesService } from './notes.service';

/** Bitácora: decisiones verificables, contexto, cierres de mes y línea de tiempo. */
@Module({
  imports: [ReportsModule, AnalysisModule],
  controllers: [NotesController],
  providers: [NotesService],
  exports: [NotesService],
})
export class NotesModule {}
