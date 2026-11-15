import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import type { Request, Response } from 'express';
import { JwtGuard } from 'src/auth/guards/jwt.guard';
import { UserId } from 'src/common/request.decorators';
import { IsMoney } from 'src/ledger/money';
import { AiService, ChatEvent } from './ai.service';
import { AiProviderError } from './llm.provider';

class HistoryItemDto {
  @IsIn(['user', 'assistant'])
  role!: 'user' | 'assistant';

  @IsString()
  @MaxLength(4000)
  content!: string;
}

class ChatDto {
  @IsString()
  @Length(1, 2000)
  message!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => HistoryItemDto)
  history?: HistoryItemDto[];
}

class ClassifyDto {
  @IsString()
  @Length(2, 140)
  description!: string;

  @IsOptional()
  @IsMoney()
  amount?: string;
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Tipo real por "magic bytes": no se confía en la extensión ni en el Content-Type. */
function sniffImage(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return 'image/jpeg';
  if (
    buf
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'image/png';
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  return null;
}

function toHttp(e: unknown): never {
  if (e instanceof AiProviderError) {
    const status =
      e.kind === 'not_configured'
        ? HttpStatus.SERVICE_UNAVAILABLE
        : e.kind === 'rate_limited'
          ? HttpStatus.TOO_MANY_REQUESTS
          : HttpStatus.BAD_GATEWAY;
    throw new HttpException(
      { statusCode: status, message: e.message, kind: e.kind },
      status,
    );
  }
  throw e;
}

@ApiTags('ai')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('ai')
export class AiController {
  constructor(private readonly ai: AiService) {}

  @Get('status')
  @ApiOperation({
    summary: 'Si la IA está configurada y con qué proveedor/modelo',
  })
  status() {
    return this.ai.status();
  }

  @Get('usage')
  @ApiOperation({
    summary:
      'Uso de IA de los últimos 30 días (llamadas, latencia, tokens, costo)',
  })
  usage(@UserId() userId: string) {
    return this.ai.usage(userId);
  }

  /**
   * Chat con herramientas. Responde text/event-stream con eventos:
   * `step` (herramienta en ejecución), `message` (respuesta final), `error`, `done`.
   */
  @Post('chat')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async chat(
    @Req() req: Request & { user: { id: string; name: string } },
    @Body() dto: ChatDto,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    let closed = false;
    req.on('close', () => (closed = true));
    const send = (e: ChatEvent | { type: 'done' }) => {
      if (!closed)
        res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    await this.ai.chat(req.user, dto.history ?? [], dto.message, send);
    send({ type: 'done' });
    res.end();
  }

  @Post('classify')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @ApiOperation({
    summary: 'Sugiere categoría para un gasto (historial del usuario + modelo)',
  })
  async classify(@UserId() userId: string, @Body() dto: ClassifyDto) {
    try {
      return await this.ai.classify(userId, dto.description, dto.amount);
    } catch (e) {
      toHttp(e);
    }
  }

  @Post('receipt')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiOperation({
    summary:
      'Extrae comercio, fecha, total e ítems de la foto de un ticket (no guarda la imagen)',
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
    }),
  )
  async receipt(
    @UserId() userId: string,
    @UploadedFile() file?: { buffer: Buffer; size: number },
  ) {
    if (!file?.buffer?.length)
      throw new BadRequestException('Adjuntá una imagen del ticket.');
    const mime = sniffImage(file.buffer);
    if (!mime)
      throw new BadRequestException(
        'Formato no soportado: usá JPG, PNG o WebP.',
      );
    try {
      return await this.ai.receipt(userId, file.buffer, mime);
    } catch (e) {
      toHttp(e);
    }
  }

  @Get('insights')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiOperation({
    summary: 'Observaciones generadas por IA a partir de métricas calculadas',
  })
  async insights(@UserId() userId: string, @Query('refresh') refresh?: string) {
    try {
      return await this.ai.insights(userId, refresh === 'true');
    } catch (e) {
      toHttp(e);
    }
  }
}
