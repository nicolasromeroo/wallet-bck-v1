import { Module } from '@nestjs/common';
import { ReportsModule } from 'src/reports/reports.module';
import { CardsController } from './cards.controller';
import { CardsService } from './cards.service';
import { InstallmentsService } from './installments.service';

/** Tarjetas de crédito: cuotas, resúmenes y compromisos futuros. */
@Module({
  imports: [ReportsModule],
  controllers: [CardsController],
  providers: [CardsService, InstallmentsService],
  exports: [CardsService, InstallmentsService],
})
export class CardsModule {}
