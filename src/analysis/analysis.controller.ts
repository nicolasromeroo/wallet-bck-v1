import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { JwtGuard } from 'src/auth/guards/jwt.guard';
import { UserId } from 'src/common/request.decorators';
import { AnalysisService } from './analysis.service';

export class AnalysisQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(6)
  @Max(24)
  months?: number;

  /** Mes a analizar en detalle (YYYY-MM). Por defecto, el último mes cerrado. */
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'month debe ser YYYY-MM' })
  month?: string;
}

@ApiTags('analysis')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('analysis')
export class AnalysisController {
  constructor(private readonly analysis: AnalysisService) {}

  @Get()
  @ApiOperation({
    summary:
      'Análisis completo: tendencias reales y en USD, estructura del gasto, desvíos por categoría, concentración, proyección y colchón',
  })
  overview(@UserId() userId: string, @Query() q: AnalysisQueryDto) {
    return this.analysis.overview(userId, q.months ?? 12, q.month);
  }
}
