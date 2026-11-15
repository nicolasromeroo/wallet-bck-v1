import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';

/**
 * Traduce errores de Prisma/Postgres a respuestas HTTP sin filtrar detalles internos.
 * Los errores de invariantes del ledger (triggers) son 500: indican un bug, no un
 * error del usuario, y se loguean completos.
 */
@Catch(
  Prisma.PrismaClientKnownRequestError,
  Prisma.PrismaClientUnknownRequestError,
)
export class PrismaExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('PrismaException');

  catch(
    err:
      | Prisma.PrismaClientKnownRequestError
      | Prisma.PrismaClientUnknownRequestError,
    host: ArgumentsHost,
  ) {
    const res = host.switchToHttp().getResponse<Response>();
    const code = 'code' in err ? err.code : undefined;
    const map: Record<string, [number, string]> = {
      P2002: [HttpStatus.CONFLICT, 'El recurso ya existe.'],
      P2025: [HttpStatus.NOT_FOUND, 'Recurso no encontrado.'],
      P2003: [HttpStatus.CONFLICT, 'El recurso está en uso por otros datos.'],
      P2034: [
        HttpStatus.CONFLICT,
        'Conflicto de concurrencia; reintentá la operación.',
      ],
    };
    const [status, message] = (code && map[code]) || [
      HttpStatus.INTERNAL_SERVER_ERROR,
      'Error interno.',
    ];
    if (status >= 500) this.logger.error(err.message);
    res.status(status).json({ statusCode: status, message });
  }
}
