import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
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
import {
  CreateCategoryDto,
  CreateExpenseDto,
  CreateIncomeDto,
  CreateTemplateDto,
  ListTransactionsQueryDto,
  OptionalPeriodQueryDto,
  PeriodQueryDto,
} from './dto/transactions.dto';
import { TransactionsService } from './transactions.service';

@ApiTags('transactions')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('transactions')
export class TransactionsController {
  constructor(private readonly tx: TransactionsService) {}

  @Get()
  list(@UserId() userId: string, @Query() q: ListTransactionsQueryDto) {
    return this.tx.list(userId, q);
  }

  @Post('expenses')
  @ApiOperation({
    summary: 'Compra, opcionalmente dividida en varias categorías',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  createExpense(
    @UserId() userId: string,
    @Body() dto: CreateExpenseDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.tx.createExpense(userId, dto, key);
  }

  @Put('expenses/:id')
  @ApiOperation({
    summary: 'Editar compra (reverso + nuevo asiento, auditado)',
  })
  editExpense(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateExpenseDto,
  ) {
    return this.tx.editExpense(userId, id, dto);
  }

  @Post('incomes')
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  createIncome(
    @UserId() userId: string,
    @Body() dto: CreateIncomeDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.tx.createIncome(userId, dto, key);
  }

  @Put('incomes/:id')
  editIncome(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateIncomeDto,
  ) {
    return this.tx.editIncome(userId, id, dto);
  }

  @Get('templates')
  templates(@UserId() userId: string) {
    return this.tx.templates(userId);
  }

  @Post('templates')
  createTemplate(@UserId() userId: string, @Body() dto: CreateTemplateDto) {
    return this.tx.createTemplate(userId, dto);
  }

  @Delete('templates/:id')
  deleteTemplate(
    @UserId() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.tx.deleteTemplate(userId, id);
  }

  @Get(':id')
  get(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.tx.get(userId, id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Anular movimiento (crea contrapartida; no borra)' })
  void(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.tx.void(userId, id);
  }
}

@ApiTags('categories')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('categories')
export class CategoriesController {
  constructor(private readonly tx: TransactionsService) {}

  @Get()
  list(@UserId() userId: string, @Query('kind') kind?: 'EXPENSE' | 'INCOME') {
    return this.tx.categories(
      userId,
      kind === 'EXPENSE' || kind === 'INCOME' ? kind : undefined,
    );
  }

  @Post()
  create(@UserId() userId: string, @Body() dto: CreateCategoryDto) {
    return this.tx.createCategory(userId, dto);
  }
}

@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('reports')
export class ReportsController {
  constructor(private readonly tx: TransactionsService) {}

  @Get('lines')
  @ApiOperation({
    summary:
      'Ingresos y gastos como líneas por categoría (sin transferencias, ajustes ni anulados)',
  })
  lines(@UserId() userId: string, @Query() q: OptionalPeriodQueryDto) {
    return this.tx.lines(userId, q);
  }

  @Get('spending-by-category')
  @ApiOperation({
    summary: 'Consumo por categoría (excluye transferencias y ajustes)',
  })
  spending(@UserId() userId: string, @Query() q: PeriodQueryDto) {
    return this.tx.spendingByCategory(userId, q);
  }
}
