import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { DeleteGastoCommand } from '../delete-gasto.command';
import { GastoRepository } from '../../repositories/gasto.repository';
import { LedgerService } from 'src/ledger/ledger.service';
import { LegacyBridgeService } from 'src/ledger/legacy-bridge.service';

@CommandHandler(DeleteGastoCommand)
export class DeleteGastoHandler implements ICommandHandler<DeleteGastoCommand> {
  constructor(
    private readonly gastoRepository: GastoRepository,
    private readonly ledger: LedgerService,
    private readonly bridge: LegacyBridgeService,
  ) {}

  async execute(command: DeleteGastoCommand) {
    const { gastoId, userId } = command;

    const existing = await this.gastoRepository.findById(gastoId);
    if (!existing) {
      throw new NotFoundException(`Gasto con id ${gastoId} no encontrado.`);
    }
    if (existing.userId !== userId) {
      throw new ForbiddenException(
        'No tenés permiso para eliminar este gasto.',
      );
    }

    // Notas vinculadas quedan sin gasto (mismo comportamiento que ON DELETE SET NULL).
    return this.ledger.transaction(async (tx) => {
      await this.bridge.removeGasto(tx, userId, gastoId);
      await tx.note.updateMany({ where: { gastoId }, data: { gastoId: null } });
      return tx.gasto.delete({ where: { id: gastoId } });
    });
  }
}
