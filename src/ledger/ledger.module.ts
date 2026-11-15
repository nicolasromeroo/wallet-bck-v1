import { Global, Module } from '@nestjs/common';
import { AuditService } from 'src/audit/audit.service';
import { PrismaModule } from 'src/prisma/prisma.module';
import { LedgerService } from './ledger.service';
import { LegacyBridgeService } from './legacy-bridge.service';

/** Núcleo contable compartido. Global para que los módulos legacy puedan usar el puente. */
@Global()
@Module({
  imports: [PrismaModule],
  providers: [LedgerService, LegacyBridgeService, AuditService],
  exports: [LedgerService, LegacyBridgeService, AuditService],
})
export class LedgerModule {}
