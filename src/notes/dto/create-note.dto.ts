import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DecisionStatus, NoteEntity, NoteKind } from '@prisma/client';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';
import { IsMoney } from 'src/ledger/money';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export class CreateNoteDto {
  @ApiProperty({ example: 'Cancelo el gimnasio' })
  @IsString()
  @Length(1, 140)
  title!: string;

  @ApiProperty({ description: 'Texto de la nota.' })
  @IsString()
  @MaxLength(5000)
  description!: string;

  @ApiPropertyOptional({ enum: NoteKind, default: 'REFLEXION' })
  @IsOptional()
  @IsEnum(NoteKind)
  kind?: NoteKind;

  @IsOptional()
  @IsBoolean()
  pinned?: boolean;

  @IsOptional()
  @IsDateString()
  remindAt?: string | null;

  @ApiPropertyOptional({ enum: NoteEntity })
  @IsOptional()
  @IsEnum(NoteEntity)
  entityType?: NoteEntity | null;

  @ApiPropertyOptional({
    description:
      'id del movimiento, cuenta, categoría o plan; o YYYY-MM si es un mes.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  entityId?: string | null;

  @ApiPropertyOptional({
    description:
      'Solo CONTEXTO vinculado a un movimiento: el gasto no cuenta para promedios, desvíos ni fijos.',
  })
  @IsOptional()
  @IsBoolean()
  excludeFromStats?: boolean;

  @ApiPropertyOptional({ example: '2026-10', description: 'Solo CIERRE_MES.' })
  @IsOptional()
  @Matches(MONTH_RE, { message: 'month debe ser YYYY-MM' })
  month?: string;

  // ── Solo DECISION ──
  @IsOptional()
  @IsDateString()
  decidedAt?: string;

  @IsOptional()
  @IsDateString()
  reviewAt?: string | null;

  @ApiPropertyOptional({
    example: '35000.00',
    description: 'Ahorro mensual esperado.',
  })
  @IsOptional()
  @IsMoney()
  expectedMonthly?: string | null;

  @ApiPropertyOptional({
    example: 'gimnasio',
    description:
      'Texto a seguir en la descripción o el comercio de tus gastos.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  trackText?: string | null;

  @IsOptional()
  @IsUUID()
  trackCategoryId?: string | null;

  @IsOptional()
  @IsEnum(DecisionStatus)
  decisionStatus?: DecisionStatus;

  // ── Vínculos legacy (pantallas /gastos y /sueldos) ──
  @IsOptional()
  @IsString()
  sueldoId?: string;

  @IsOptional()
  @IsString()
  gastoId?: string;
}
