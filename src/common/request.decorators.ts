import {
  BadRequestException,
  createParamDecorator,
  ExecutionContext,
} from '@nestjs/common';

/** id del usuario autenticado (lo carga JwtStrategy en req.user). */
export const UserId = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => {
    const req = ctx.switchToHttp().getRequest<{ user: { id: string } }>();
    return req.user.id;
  },
);

const KEY_RE = /^[A-Za-z0-9_\-:.]{8,128}$/;

/**
 * Header `Idempotency-Key` opcional. Reintentar una escritura con la misma clave
 * devuelve el resultado original en lugar de duplicar el movimiento.
 */
export const IdempotencyKey = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): string | undefined => {
    const req = ctx
      .switchToHttp()
      .getRequest<{ headers: Record<string, string | string[] | undefined> }>();
    const raw = req.headers['idempotency-key'];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || !KEY_RE.test(raw)) {
      throw new BadRequestException(
        'Idempotency-Key inválida: 8 a 128 caracteres [A-Za-z0-9_-:.]',
      );
    }
    return raw;
  },
);
