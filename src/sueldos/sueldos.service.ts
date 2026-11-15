import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { AddSueldoDto } from './dto/add-sueldo.dto';
import { LedgerService } from 'src/ledger/ledger.service';
import { LegacyBridgeService } from 'src/ledger/legacy-bridge.service';

@Injectable()
export class SueldosService {
  constructor(
    private prismaService: PrismaService,
    private ledger: LedgerService,
    private bridge: LegacyBridgeService,
  ) {}

  async addSueldo(userId: string, addSueldoDto: AddSueldoDto) {
    return this.ledger.transaction(async (tx) => {
      const s = await tx.sueldo.create({
        data: {
          monto: addSueldoDto.monto,
          tipo: addSueldoDto.tipo ?? 'SUELDO',
          userId,
        },
      });
      await this.bridge.syncSueldo(tx, s);
      return s;
    });
  }

  // obtener porcentaje del sueldo usado en gastos
  async getPorcentajeSueldoUsado(userId: string) {
    const ingresos = await this.prismaService.sueldo.aggregate({
      where: { userId },
      _sum: { monto: true },
    });

    const gastos = await this.prismaService.gasto.aggregate({
      // se suman todos los gastos del usuario
      where: { userId },
      _sum: { monto: true },
    });

    if (!ingresos._sum.monto || ingresos._sum.monto === 0) {
      return 0;
    }

    const porcentajeUsado =
      ((gastos._sum.monto || 0) / ingresos._sum.monto) * 100;
    return porcentajeUsado;
  }

  // alertas si se gasta más de x% del sueldo
  /**
   * Verifica si el porcentaje del sueldo usado por un usuario supera un umbral de alerta dado.
   *
   * @param userId - El identificador único del usuario cuyo uso de sueldo se está verificando.
   * @param porcentajeAlerta - El porcentaje de alerta para comparar. Este valor lo define quien llama a la función,
   *   por ejemplo, puedes pasar 80 para verificar si el usuario ha usado más del 80% de su sueldo.
   * @returns Una promesa que resuelve a `true` si el porcentaje usado supera el umbral de alerta, de lo contrario `false`.
   *
   * @example
   * // Verificar si el usuario '123' superó el 80% de uso del sueldo
   * const haSuperado = await checkAlertaPorcentaje('123', 80);
   * if (haSuperado) {
   *   // Disparar alerta
   * }
   */
  async checkAlertaPorcentaje(userId: string, porcentajeAlerta: number) {
    const porcentajeUsado = await this.getPorcentajeSueldoUsado(userId);
    return porcentajeUsado > porcentajeAlerta;
  }

  // cierre mensual (mes cerrado no editable) - devuelve el sueldo y los gastos del mes actual
  async cierreMes(userId: string) {
    // Obtener el mes y año actual
    const now = new Date();
    const mesActual = now.getMonth() + 1; // getMonth() es 0-indexed
    const anioActual = now.getFullYear();

    // busca el sueldo más reciente del mes actual
    const sueldoMes = await this.prismaService.sueldo.findFirst({
      where: {
        userId,
        fecha: {
          gte: new Date(anioActual, mesActual - 1, 1),
          lt: new Date(anioActual, mesActual, 1),
        },
      },
      orderBy: { fecha: 'desc' },
    });

    // busca los gastos del mes actual
    const gastosMes = await this.prismaService.gasto.findMany({
      where: {
        userId,
        fecha: {
          gte: new Date(anioActual, mesActual - 1, 1),
          lt: new Date(anioActual, mesActual, 1),
        },
      },
    });

    return { sueldo: sueldoMes, gastos: gastosMes };
  }

  async getSueldosByUserId(userId: string) {
    return this.prismaService.sueldo.findMany({
      where: { userId },
      orderBy: { fecha: 'desc' },
    });
  }

  /** Lanza 404 si el ingreso no existe o pertenece a otro usuario. */
  private async assertOwned(userId: string, sueldoId: string) {
    const sueldo = await this.prismaService.sueldo.findFirst({
      where: { id: sueldoId, userId },
      select: { id: true },
    });
    if (!sueldo) throw new NotFoundException('Ingreso no encontrado.');
  }

  async updateSueldo(
    userId: string,
    sueldoId: string,
    monto: number,
    tipo?: string,
  ) {
    await this.assertOwned(userId, sueldoId);
    return this.ledger.transaction(async (tx) => {
      const s = await tx.sueldo.update({
        where: { id: sueldoId },
        data: { monto, ...(tipo && { tipo }) },
      });
      await this.bridge.syncSueldo(tx, s);
      return s;
    });
  }

  async deleteSueldo(userId: string, sueldoId: string) {
    await this.assertOwned(userId, sueldoId);
    return this.ledger.transaction(async (tx) => {
      await this.bridge.removeSueldo(tx, userId, sueldoId);
      await tx.note.updateMany({ where: { sueldoId }, data: { sueldoId: null } });
      return tx.sueldo.delete({ where: { id: sueldoId } });
    });
  }
}
