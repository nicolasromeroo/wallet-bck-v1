import {
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
} from 'class-validator';

export class UpdateSueldoDto {
  @IsUUID()
  sueldoId!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  monto!: number;

  @IsOptional()
  @IsString()
  tipo?: string;
}

export class DeleteSueldoDto {
  @IsUUID()
  sueldoId!: string;
}
