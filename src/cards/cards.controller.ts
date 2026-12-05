import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseBoolPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from 'src/auth/guards/jwt.guard';
import { UserId } from 'src/common/request.decorators';
import { CardsService } from './cards.service';
import {
  CreateExistingPlanDto,
  MonthsQueryDto,
  PayStatementDto,
} from './dto/cards.dto';

@ApiTags('cards')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('cards')
export class CardsController {
  constructor(private readonly cards: CardsService) {}

  @Get()
  @ApiOperation({
    summary: 'Tarjetas: próximo vencimiento, atrasos, deuda y uso del límite',
  })
  overview(@UserId() userId: string) {
    return this.cards.overview(userId);
  }

  @Get('commitments')
  @ApiOperation({
    summary:
      'Cuotas y fijos comprometidos por mes, y cuánto queda libre para gastar',
  })
  commitments(@UserId() userId: string, @Query() q: MonthsQueryDto) {
    return this.cards.commitments(userId, q.months ?? 12);
  }

  @Get('plans')
  @ApiOperation({ summary: 'Planes de cuotas (de todas las tarjetas)' })
  plans(
    @UserId() userId: string,
    @Query('includeFinished', new ParseBoolPipe({ optional: true }))
    includeFinished?: boolean,
  ) {
    return this.cards.plans(userId, undefined, includeFinished ?? false);
  }

  @Post('plans/existing')
  @ApiOperation({ summary: 'Cargar cuotas que ya venías pagando' })
  createExisting(@UserId() userId: string, @Body() dto: CreateExistingPlanDto) {
    return this.cards.createExisting(userId, dto);
  }

  @Delete('plans/:planId')
  @ApiOperation({
    summary: 'Cancelar un plan (anula su asiento con un reverso auditado)',
  })
  cancelPlan(
    @UserId() userId: string,
    @Param('planId', ParseUUIDPipe) planId: string,
  ) {
    return this.cards.cancelPlan(userId, planId);
  }

  @Get(':id/statements')
  @ApiOperation({ summary: 'Resúmenes estimados mes a mes con sus cuotas' })
  statements(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: MonthsQueryDto,
  ) {
    return this.cards.statements(userId, id, q.months ?? 12);
  }

  @Get(':id/plans')
  cardPlans(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('includeFinished', new ParseBoolPipe({ optional: true }))
    includeFinished?: boolean,
  ) {
    return this.cards.plans(userId, id, includeFinished ?? false);
  }

  @Post(':id/statements/:month/pay')
  @ApiOperation({
    summary:
      'Pagar el resumen: transferencia a la tarjeta + cuotas marcadas como pagadas',
  })
  pay(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('month') month: string,
    @Body() dto: PayStatementDto,
  ) {
    return this.cards.payStatement(userId, id, month, dto);
  }

  @Delete(':id/statements/:month/pay')
  @ApiOperation({ summary: 'Desmarcar un resumen pagado por error' })
  unmark(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('month') month: string,
  ) {
    return this.cards.unmarkStatement(userId, id, month);
  }
}
