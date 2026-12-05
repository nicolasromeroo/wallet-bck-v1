import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { UserId } from '../common/request.decorators';
import { StatsService } from './stats.service';

/**
 * Se mantiene la ruta /ml para no romper el frontend. Las rutas /ml/train/* ya
 * no existen: no hay modelos que entrenar.
 */
@UseGuards(JwtGuard)
@Controller('ml')
export class StatsController {
  constructor(private readonly stats: StatsService) {}

  /** Body: { "description": "McDonald's" } → { categoria, confidence, allProbabilities, source } */
  @Post('classify')
  @HttpCode(HttpStatus.OK)
  classify(@Body('description') description: string) {
    return this.stats.classifyExpense(description ?? '');
  }

  /** → { predictedExpense, dailyBurnRate, confidence } */
  @Get('forecast')
  forecast(@UserId() userId: string) {
    return this.stats.forecastExpenses(userId);
  }

  /** → { anomalies, scanned, windowDays, source, baseline, message? } */
  @Get('anomalies')
  anomalies(@UserId() userId: string) {
    return this.stats.detectAnomalies(userId);
  }
}
