import { Module } from '@nestjs/common';
import { ReportsDashboardController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({
  controllers: [ReportsDashboardController],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsModule {}
