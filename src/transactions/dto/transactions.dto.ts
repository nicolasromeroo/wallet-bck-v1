import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CategoryKind, EntryType } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsHexColor,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { InstallmentsInputDto } from 'src/cards/dto/cards.dto';
import { IsMoney, PERCENT_RE, numberToString } from 'src/ledger/money';

export class ExpenseLineDto {
  @ApiProperty()
  @IsUUID()
  categoryId!: string;

  @ApiPropertyOptional({ example: '12000.00' })
  @IsOptional()
  @IsMoney()
  amount?: string;

  @ApiPropertyOptional({
    example: '40',
    description: 'Porcentaje del total (0–100).',
  })
  @IsOptional()
  @Transform(numberToString)
  @Matches(PERCENT_RE, {
    message: 'percentage debe ser un número de 0 a 100 con hasta 4 decimales',
  })
  percentage?: string;

  @ApiPropertyOptional({
    description: 'Esta línea recibe el importe que falte asignar.',
  })
  @IsOptional()
  @IsBoolean()
  remainder?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(140)
  description?: string;

  @IsOptional()
  @Transform(numberToString)
  @Matches(/^\d{1,9}(\.\d{1,4})?$/)
  quantity?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(30, { each: true })
  tags?: string[];
}

export class CreateExpenseDto {
  @ApiProperty({
    description: 'Cuenta desde la que se paga (incluye tarjetas).',
  })
  @IsUUID()
  accountId!: string;

  @ApiProperty({ example: '25000.00' })
  @IsMoney()
  total!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  date?: string;

  @ApiPropertyOptional({ example: 'Almacén Don José' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  merchant?: string;

  @ApiProperty({ example: 'Compra semanal' })
  @IsString()
  @Length(1, 140)
  description!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @ApiPropertyOptional({
    type: [ExpenseLineDto],
    description:
      'Sin líneas, la compra queda "Sin clasificar" y marcada para revisar.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ExpenseLineDto)
  lines?: ExpenseLineDto[];

  @ApiPropertyOptional({
    type: InstallmentsInputDto,
    description:
      'Solo tarjetas de crédito. `total` es el precio de contado; si hay interés, la diferencia va a "Intereses y financiación". Sin este campo, una compra con tarjeta es 1 pago.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => InstallmentsInputDto)
  installments?: InstallmentsInputDto;
}

export class CreateIncomeDto {
  @IsUUID()
  accountId!: string;

  @ApiProperty({ example: '850000.00' })
  @IsMoney()
  amount!: string;

  @IsOptional()
  @IsDateString()
  date?: string;

  @IsString()
  @Length(1, 140)
  description!: string;

  @ApiPropertyOptional({
    description: 'Categoría de ingreso (default: "Otros ingresos").',
  })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class ListTransactionsQueryDto {
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  @IsOptional()
  @IsUUID()
  accountId?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @IsEnum(EntryType)
  type?: EntryType;

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  needsReview?: boolean;

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  includeVoided?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @ApiPropertyOptional({
    description: 'Cursor: id del último elemento de la página anterior.',
  })
  @IsOptional()
  @IsUUID()
  cursor?: string;
}

export class TemplateLineDto {
  @IsUUID()
  categoryId!: string;

  @IsOptional()
  @IsMoney()
  amount?: string;

  @IsOptional()
  @Transform(numberToString)
  @Matches(PERCENT_RE)
  percentage?: string;

  @IsOptional()
  @IsBoolean()
  remainder?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(140)
  description?: string;
}

export class CreateTemplateDto {
  @IsString()
  @Length(1, 60)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  merchant?: string;

  @IsOptional()
  @IsUUID()
  accountId?: string;

  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => TemplateLineDto)
  lines!: TemplateLineDto[];
}

export class CreateCategoryDto {
  @IsString()
  @Length(1, 40)
  name!: string;

  @IsEnum(CategoryKind)
  kind!: CategoryKind;

  @IsOptional()
  @IsUUID()
  parentId?: string;

  @IsOptional()
  @IsHexColor()
  color?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  icon?: string;
}

export class PeriodQueryDto {
  @IsDateString()
  from!: string;

  @IsDateString()
  to!: string;
}

export class OptionalPeriodQueryDto {
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}
