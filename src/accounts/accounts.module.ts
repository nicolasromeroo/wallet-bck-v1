import { Module } from '@nestjs/common';
import { AccountsController, TransfersController } from './accounts.controller';
import { AccountsService } from './accounts.service';

@Module({
  controllers: [AccountsController, TransfersController],
  providers: [AccountsService],
  exports: [AccountsService],
})
export class AccountsModule {}
