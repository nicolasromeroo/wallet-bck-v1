import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AccountType } from '@prisma/client';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsHexColor,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { IsMoney } from 'src/ledger/money';

export class CreateAccountDto {
  @ApiProperty({ example: 'Brubank' })
  @IsString()
  @Length(1, 60)
  name!: string;

  @ApiProperty({ enum: AccountType })
  @IsEnum(AccountType)
  type!: AccountType;

  @ApiPropertyOptional({
    example: 'ARS',
    default: 'ARS',
    description: 'ARS, USD o USDT (stablecoin, valuada al dólar cripto).',
  })
  @IsOptional()
  @IsIn(['ARS', 'USD', 'USDT'], {
    message: 'currency debe ser ARS, USD o USDT',
  })
  currency?: string;

  @ApiPropertyOptional({ example: 'Brubank S.A.U.' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  institution?: string;

  @ApiPropertyOptional({ example: '#6d28d9' })
  @IsOptional()
  @IsHexColor()
  color?: string;

  @ApiPropertyOptional({ example: 'landmark' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  icon?: string;

  @ApiPropertyOptional({
    example: '200000.00',
    description:
      'Saldo actual al crear la cuenta. En tarjetas de crédito: deuda actual (positiva).',
  })
  @IsOptional()
  @IsMoney()
  openingBalance?: string;

  @ApiPropertyOptional({
    description: 'Fecha del saldo inicial (default: ahora).',
  })
  @IsOptional()
  @IsDateString()
  openingDate?: string;

  @ApiPropertyOptional({ example: '500000.00' })
  @IsOptional()
  @IsMoney()
  creditLimit?: string;

  @ApiPropertyOptional({
    example: 25,
    description: 'Solo tarjetas: día de cierre del resumen (1–31).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  closingDay?: number;

  @ApiPropertyOptional({
    example: 5,
    description: 'Solo tarjetas: día de vencimiento del pago (1–31).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  dueDay?: number;
}

export class UpdateAccountDto {
  @IsOptional()
  @IsString()
  @Length(1, 60)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  institution?: string;

  @IsOptional()
  @IsHexColor()
  color?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  icon?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsMoney()
  creditLimit?: string;

  @ApiPropertyOptional({
    example: 25,
    description: 'Solo tarjetas: día de cierre del resumen (1–31).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  closingDay?: number;

  @ApiPropertyOptional({
    example: 5,
    description: 'Solo tarjetas: día de vencimiento del pago (1–31).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  dueDay?: number;
}

export class TransferDto {
  @ApiProperty()
  @IsUUID()
  fromAccountId!: string;

  @ApiProperty()
  @IsUUID()
  toAccountId!: string;

  @ApiProperty({ example: '50000.00' })
  @IsMoney()
  amount!: string;

  @ApiPropertyOptional({
    example: '0.00',
    description: 'Comisión cobrada en la cuenta de origen.',
  })
  @IsOptional()
  @IsMoney()
  fee?: string;

  @ApiPropertyOptional({
    example: '121000.00',
    description:
      'Solo entre monedas distintas (ej. USD → ARS): importe que entra en la cuenta destino, en su moneda.',
  })
  @IsOptional()
  @IsMoney()
  toAmount?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  date?: string;

  @ApiPropertyOptional({ example: 'Depósito en Brubank' })
  @IsOptional()
  @IsString()
  @MaxLength(140)
  description?: string;
}

export class MovementsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @IsDateString()
  before?: string;
}
