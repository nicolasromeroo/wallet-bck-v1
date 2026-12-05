import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { IsMoney } from 'src/ledger/money';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_MSG = 'debe ser un mes con formato YYYY-MM';

/**
 * Cuotas de una compra con tarjeta (va dentro de CreateExpenseDto).
 * `total` de la compra = precio de CONTADO. Si hay interés, se informa el valor de
 * cada cuota (lo que figura en el resumen) o el total financiado; la diferencia
 * se registra como gasto en "Intereses y financiación".
 */
export class InstallmentsInputDto {
  @ApiProperty({ example: 6, minimum: 1, maximum: 72 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(72)
  count!: number;

  @ApiPropertyOptional({
    example: '21500.00',
    description: 'Valor de cada cuota, con interés incluido.',
  })
  @IsOptional()
  @IsMoney()
  installmentAmount?: string;

  @ApiPropertyOptional({
    example: '129000.00',
    description: 'Total a pagar sumando todas las cuotas.',
  })
  @IsOptional()
  @IsMoney()
  totalAmount?: string;

  @ApiPropertyOptional({
    example: '2026-12',
    description:
      'Mes en que vence la cuota 1. Por defecto se calcula con el cierre de la tarjeta.',
  })
  @IsOptional()
  @Matches(MONTH_RE, { message: `firstDueMonth ${MONTH_MSG}` })
  firstDueMonth?: string;
}

/** Cuotas que ya venías pagando antes de usar la app. */
export class CreateExistingPlanDto {
  @ApiProperty()
  @IsUUID()
  accountId!: string;

  @ApiProperty({ example: 'Heladera Frávega' })
  @IsString()
  @Length(1, 140)
  description!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  merchant?: string;

  @ApiProperty({ example: 12 })
  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(72)
  installmentsCount!: number;

  @ApiProperty({ example: '45000.00', description: 'Valor de cada cuota.' })
  @IsMoney()
  installmentAmount!: string;

  @ApiProperty({ example: 3, description: 'Cuotas ya pagadas.' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(71)
  paidCount!: number;

  @ApiProperty({
    example: '2026-12',
    description: 'Mes en que vence la próxima cuota a pagar.',
  })
  @Matches(MONTH_RE, { message: `nextDueMonth ${MONTH_MSG}` })
  nextDueMonth!: string;

  @ApiPropertyOptional({
    example: '480000.00',
    description:
      'Precio de contado, si lo sabés (para calcular el interés). Si no, se asume sin interés.',
  })
  @IsOptional()
  @IsMoney()
  principal?: string;

  @ApiPropertyOptional({
    default: true,
    description:
      'Sumar lo que falta pagar a la deuda de la tarjeta. Desactivalo si el saldo de la tarjeta ya lo incluye.',
  })
  @IsOptional()
  @IsBoolean()
  registerDebt?: boolean;
}

export class PayStatementDto {
  @ApiPropertyOptional({
    description:
      'Cuenta desde la que pagás. Sin cuenta, solo se marca el resumen como pagado (ej. ya cargaste la transferencia).',
  })
  @IsOptional()
  @IsUUID()
  fromAccountId?: string;

  @ApiPropertyOptional({
    description: 'Importe pagado. Por defecto, lo que falta pagar del resumen.',
  })
  @IsOptional()
  @IsMoney()
  amount?: string;

  @IsOptional()
  @IsDateString()
  date?: string;
}

export class MonthsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(36)
  months?: number;
}
