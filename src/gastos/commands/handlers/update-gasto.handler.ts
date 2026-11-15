import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { NotFoundException } from '@nestjs/common';
import { UpdateGastoCommand } from '../update-gasto.command';
import { GastoRepository } from '../../repositories/gasto.repository';
import { LedgerService } from 'src/ledger/ledger.service';
import { LegacyBridgeService } from 'src/ledger/legacy-bridge.service';

@CommandHandler(UpdateGastoCommand)
export class UpdateGastoHandler implements ICommandHandler<UpdateGastoCommand> {
  constructor(
    private readonly gastoRepository: GastoRepository,
    private readonly ledger: LedgerService,
    private readonly bridge: LegacyBridgeService,
  ) {}

  async execute(command: UpdateGastoCommand) {
    const { gastoId, userId, monto, descripcion, esExtraordinario, categoria } =
      command;

    const existing = await this.gastoRepository.findById(gastoId);
    // Mismo 404 para "no existe" y "es de otro usuario": no revela ids ajenos.
    if (!existing || existing.userId !== userId) {
      throw new NotFoundException(`Gasto con id ${gastoId} no encontrado.`);
    }

    // Solo incluir campos que efectivamente vienen (no undefined)
    const updateData: any = {};

    if (monto !== undefined) {
      updateData.monto = monto;
    }
    if (descripcion !== undefined) {
      updateData.descripcion = descripcion;
    }
    if (esExtraordinario !== undefined) {
      updateData.esExtraordinario = esExtraordinario;
    }
    if (categoria !== undefined) {
      updateData.categoria = categoria || null; // "" → null, con valor → se guarda
    }

    return this.ledger.transaction(async (tx) => {
      const g = await tx.gasto.update({ where: { id: gastoId }, data: updateData });
      await this.bridge.syncGasto(tx, g);
      return g;
    });
  }
}
