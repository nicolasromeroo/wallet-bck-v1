import {
  Controller,
  Get,
  ParseIntPipe,
  Query,
  UseGuards,
  DefaultValuePipe,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from 'src/auth/guards/jwt.guard';
import { UserId } from 'src/common/request.decorators';
import { ReportsService } from './reports.service';

@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('reports')
export class ReportsDashboardController {
  constructor(private readonly reports: ReportsService) {}

  @Get('cash-flow')
  @ApiOperation({ summary: 'Ingresos, gastos y ahorro por mes' })
  cashFlow(
    @UserId() userId: string,
    @Query('months', new DefaultValuePipe(6), ParseIntPipe) months: number,
    @Query('currency') currency?: string,
  ) {
    return this.reports.cashFlow(userId, months, parseCurrency(currency));
  }

  @Get('net-worth')
  @ApiOperation({ summary: 'Patrimonio neto al cierre de cada mes' })
  netWorth(
    @UserId() userId: string,
    @Query('months', new DefaultValuePipe(12), ParseIntPipe) months: number,
    @Query('scope') scope?: string,
  ) {
    return this.reports.netWorthSeries(
      userId,
      months,
      'ARS',
      scope === 'spendable',
    );
  }

  @Get('month-summary')
  monthSummary(@UserId() userId: string, @Query('month') month?: string) {
    return this.reports.monthSummary(userId, month);
  }

  @Get('recurring')
  @ApiOperation({
    summary: 'Gastos recurrentes detectados (heurística, no IA)',
  })
  recurring(@UserId() userId: string) {
    return this.reports.recurring(userId);
  }
}

/** Moneda soportada (ARS, USD, USDT); cualquier otra cosa cae en ARS. */
function parseCurrency(c?: string) {
  return c && ['ARS', 'USD', 'USDT'].includes(c) ? c : 'ARS';
}
