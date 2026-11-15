/**
 * Migra Gasto/Sueldo (modelo legacy con saldo global) al ledger.
 *
 *   npm run ledger:migrate-legacy              # dry-run: ejecuta todo y hace ROLLBACK
 *   npm run ledger:migrate-legacy -- --apply   # aplica
 *   ... -- --user <userId>                     # un solo usuario
 *
 * Garantías:
 * - No modifica ni borra filas de Gasto/Sueldo.
 * - Idempotente: solo procesa filas sin asiento activo (legacyGastoId/legacySueldoId únicos).
 * - Un usuario = una transacción. Si su verificación no cuadra, se revierte solo ese usuario.
 * - Verificación exacta: saldo de la Cuenta principal (asientos legacy) ==
 *   Σ redondeo(sueldos) − Σ redondeo(gastos), centavo por centavo.
 */
import { Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { LedgerModule } from 'src/ledger/ledger.module';
import { LedgerService, Tx } from 'src/ledger/ledger.service';
import { LegacyBridgeService } from 'src/ledger/legacy-bridge.service';
import { Decimal, ZERO, roundCents, sum } from 'src/ledger/money';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath:
        process.env.NODE_ENV === 'production'
          ? ['.env.production']
          : ['.env.development', '.env'],
    }),
    PrismaModule,
    LedgerModule,
  ],
})
class MigrationModule {}

class DryRunRollback extends Error {}

export interface UserReport {
  userId: string;
  gastosPosted: number;
  sueldosPosted: number;
  alreadyMigrated: number;
  skipped: { id: string; reason: string }[];
  expectedBalance: string;
  ledgerBalance: string;
  /** Lo que mostraba la app vieja (suma en float), para comparar. */
  legacyFloatBalance: number;
  ok: boolean;
}

export async function migrateUser(
  prisma: PrismaService,
  ledger: LedgerService,
  bridge: LegacyBridgeService,
  userId: string,
  apply: boolean,
): Promise<UserReport> {
  let report!: UserReport;
  try {
    await ledger.transaction(
      async (tx: Tx) => {
        const [gastos, sueldos] = await Promise.all([
          tx.gasto.findMany({ where: { userId }, orderBy: { fecha: 'asc' } }),
          tx.sueldo.findMany({ where: { userId }, orderBy: { fecha: 'asc' } }),
        ]);
        const migrated = await tx.journalEntry.findMany({
          // Cualquier asiento vinculado, vigente o anulado: si el usuario anuló un
          // movimiento migrado desde la app nueva, no se vuelve a crear.
          where: {
            userId,
            OR: [
              { legacyGastoId: { not: null } },
              { legacySueldoId: { not: null } },
            ],
          },
          select: { legacyGastoId: true, legacySueldoId: true },
        });
        const doneG = new Set(
          migrated.map((m) => m.legacyGastoId).filter(Boolean),
        );
        const doneS = new Set(
          migrated.map((m) => m.legacySueldoId).filter(Boolean),
        );

        report = {
          userId,
          gastosPosted: 0,
          sueldosPosted: 0,
          alreadyMigrated: doneG.size + doneS.size,
          skipped: [],
          expectedBalance: '',
          ledgerBalance: '',
          legacyFloatBalance:
            sueldos.reduce((a, s) => a + s.monto, 0) -
            gastos.reduce((a, g) => a + g.monto, 0),
          ok: false,
        };

        // Sin datos legacy no hay nada que migrar (y no se crea una cuenta vacía).
        if (gastos.length === 0 && sueldos.length === 0) {
          report.expectedBalance = report.ledgerBalance = '0.00';
          report.ok = true;
          if (!apply) throw new DryRunRollback();
          return;
        }

        for (const s of sueldos) {
          if (doneS.has(s.id)) continue;
          const r = await bridge.syncSueldo(tx, s);
          if (r.status === 'posted') report.sueldosPosted++;
          else report.skipped.push({ id: s.id, reason: `Sueldo: ${r.reason}` });
        }
        for (const g of gastos) {
          if (doneG.has(g.id)) continue;
          const r = await bridge.syncGasto(tx, g);
          if (r.status === 'posted') report.gastosPosted++;
          else report.skipped.push({ id: g.id, reason: `Gasto: ${r.reason}` });
        }

        // Verificación exacta.
        const positive = (v: Decimal) => (v.gt(0) ? v : ZERO);
        const expected = sum(
          sueldos.map((s) => positive(roundCents(s.monto))),
        ).minus(sum(gastos.map((g) => positive(roundCents(g.monto)))));
        const acc = await bridge.primaryAccount(tx, userId);
        const agg = await tx.posting.aggregate({
          where: {
            ledgerAccountId: acc.ledgerAccount!.id,
            entry: {
              voidedAt: null,
              OR: [
                { legacyGastoId: { not: null } },
                { legacySueldoId: { not: null } },
              ],
            },
          },
          _sum: { amount: true },
        });
        const actual = agg._sum.amount ?? ZERO;
        report.expectedBalance = expected.toFixed(2);
        report.ledgerBalance = actual.toFixed(2);
        // La comparación estricta solo vale en la primera migración del usuario: después,
        // ediciones hechas en la app nueva cambian legítimamente los importes.
        const firstRun = report.alreadyMigrated === 0;
        report.ok = !firstRun || expected.eq(actual);
        if (!report.ok) {
          throw new Error(
            `Verificación fallida para ${userId}: esperado ${report.expectedBalance}, ledger ${report.ledgerBalance}`,
          );
        }
        if (!apply) throw new DryRunRollback();
      },
      { timeoutMs: 300_000 },
    );
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const userIdx = args.indexOf('--user');
  const onlyUser = userIdx >= 0 ? args[userIdx + 1] : undefined;
  const log = new Logger('migrate-legacy');

  const app = await NestFactory.createApplicationContext(MigrationModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);
  const ledger = app.get(LedgerService);
  const bridge = app.get(LegacyBridgeService);

  const users = await prisma.user.findMany({
    where: onlyUser ? { id: onlyUser } : {},
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  log.log(
    `${apply ? 'APLICANDO' : 'DRY-RUN (sin cambios)'} · ${users.length} usuario(s)`,
  );

  let failures = 0;
  for (const u of users) {
    try {
      const r = await migrateUser(prisma, ledger, bridge, u.id, apply);
      log.log(
        `${u.id} · gastos +${r.gastosPosted} · ingresos +${r.sueldosPosted} · ya migrados ${r.alreadyMigrated} · ` +
          `omitidos ${r.skipped.length} · saldo ledger ${r.ledgerBalance} (app vieja: ${r.legacyFloatBalance.toFixed(2)}) · OK`,
      );
      r.skipped.forEach((s) => log.warn(`  omitido ${s.id}: ${s.reason}`));
    } catch (err) {
      failures++;
      log.error(`${u.id} · ${(err as Error).message}`);
    }
  }
  await app.close();
  if (failures > 0) {
    log.error(
      `${failures} usuario(s) con error; sus cambios fueron revertidos.`,
    );
    process.exit(1);
  }
  log.log(
    apply
      ? 'Migración aplicada.'
      : 'Dry-run OK. Ejecutá con --apply para aplicar.',
  );
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
