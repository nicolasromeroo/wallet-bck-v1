import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseBoolPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtGuard } from 'src/auth/guards/jwt.guard';
import { IdempotencyKey, UserId } from 'src/common/request.decorators';
import { AccountsService } from './accounts.service';
import {
  CreateAccountDto,
  MovementsQueryDto,
  TransferDto,
  UpdateAccountDto,
} from './dto/accounts.dto';

@ApiTags('accounts')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('accounts')
export class AccountsController {
  constructor(private readonly accounts: AccountsService) {}

  @Get()
  @ApiOperation({ summary: 'Cuentas con saldo calculado desde el ledger' })
  list(
    @UserId() userId: string,
    @Query('includeInactive', new ParseBoolPipe({ optional: true }))
    includeInactive?: boolean,
  ) {
    return this.accounts.list(userId, includeInactive);
  }

  @Get('summary')
  @ApiOperation({ summary: 'Patrimonio neto por moneda (activos − pasivos)' })
  summary(@UserId() userId: string) {
    return this.accounts.summary(userId);
  }

  @Post()
  create(@UserId() userId: string, @Body() dto: CreateAccountDto) {
    return this.accounts.create(userId, dto);
  }

  @Get(':id')
  get(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.accounts.get(userId, id);
  }

  @Patch(':id')
  update(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAccountDto,
  ) {
    return this.accounts.update(userId, id, dto);
  }

  @Delete(':id')
  @ApiOperation({
    summary:
      'Eliminar cuenta sin movimientos (si tiene, se archiva con PATCH isActive=false)',
  })
  remove(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.accounts.remove(userId, id);
  }

  @Get(':id/movements')
  movements(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: MovementsQueryDto,
  ) {
    return this.accounts.movements(userId, id, q);
  }
}

@ApiTags('transfers')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('transfers')
export class TransfersController {
  constructor(private readonly accounts: AccountsService) {}

  @Post()
  @ApiOperation({ summary: 'Transferencia interna (no es ingreso ni gasto)' })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  transfer(
    @UserId() userId: string,
    @Body() dto: TransferDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.accounts.transfer(userId, dto, key);
  }
}
