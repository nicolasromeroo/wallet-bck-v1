import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from 'src/auth/guards/jwt.guard';
import { UserId } from 'src/common/request.decorators';
import { PeriodQueryDto } from 'src/transactions/dto/transactions.dto';
import { ReconcileDto, ReconciliationService } from './reconciliation.service';

@ApiTags('reconciliations')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('reconciliations')
export class ReconciliationController {
  constructor(private readonly rec: ReconciliationService) {}

  @Get('preview')
  @ApiOperation({
    summary:
      'Saldo calculado, diferencia y movimientos recientes (sin efectos)',
  })
  preview(
    @UserId() userId: string,
    @Query('accountId', ParseUUIDPipe) accountId: string,
    @Query('observedBalance') observed?: string,
    @Query('asOf') asOf?: string,
  ) {
    if (observed !== undefined && !/^-?\d{1,15}(\.\d{1,2})?$/.test(observed))
      observed = undefined;
    if (asOf !== undefined && Number.isNaN(Date.parse(asOf))) asOf = undefined;
    return this.rec.preview(userId, accountId, observed, asOf);
  }

  @Post()
  @ApiOperation({
    summary: 'Conciliar: registra ajuste solo si hay diferencia',
  })
  reconcile(@UserId() userId: string, @Body() dto: ReconcileDto) {
    return this.rec.reconcile(userId, dto);
  }

  @Get()
  history(
    @UserId() userId: string,
    @Query('accountId', new ParseUUIDPipe({ optional: true }))
    accountId?: string,
  ) {
    return this.rec.history(userId, accountId);
  }

  @Get('report/unexplained')
  @ApiOperation({
    summary: 'Diferencias no explicadas por cuenta y alertas de recurrencia',
  })
  unexplained(@UserId() userId: string, @Query() q: PeriodQueryDto) {
    return this.rec.unexplainedReport(userId, q.from, q.to);
  }

  @Post(':id/reverse')
  reverse(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.rec.reverse(userId, id);
  }
}
