/**
 * Datos ficticios para desarrollo. Pasa por los servicios reales, así que respeta
 * todas las invariantes del ledger.
 *
 *   npm run seed     → usuario demo@wallet.dev / demo1234
 *
 * Se niega a correr en producción. Es re-ejecutable: si el usuario demo existe, no hace nada.
 */
import { Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { AccountsService } from 'src/accounts/accounts.service';
import { LedgerModule } from 'src/ledger/ledger.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReconciliationService } from 'src/reconciliation/reconciliation.service';
import { TransactionsService } from 'src/transactions/transactions.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.development', '.env'],
    }),
    PrismaModule,
    LedgerModule,
  ],
  providers: [AccountsService, TransactionsService, ReconciliationService],
})
class SeedModule {}

const EMAIL = 'demo@wallet.dev';
const daysAgo = (n: number) =>
  new Date(Date.now() - n * 86_400_000).toISOString();

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('El seed no corre en producción.');
  }
  const log = new Logger('seed');
  const app = await NestFactory.createApplicationContext(SeedModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);
  const accounts = app.get(AccountsService);
  const tx = app.get(TransactionsService);
  const rec = app.get(ReconciliationService);

  if (await prisma.user.findUnique({ where: { email: EMAIL } })) {
    log.log(`${EMAIL} ya existe; nada que hacer.`);
    await app.close();
    return;
  }
  const user = await prisma.user.create({
    data: {
      email: EMAIL,
      name: 'Demo',
      password: await bcrypt.hash('demo1234', 12),
    },
  });
  const u = user.id;

  const cash = await accounts.create(u, {
    name: 'Efectivo',
    type: 'CASH',
    openingBalance: '200000',
    openingDate: daysAgo(30),
    color: '#16a34a',
  });
  const bank = await accounts.create(u, {
    name: 'Brubank',
    type: 'BANK',
    institution: 'Brubank',
    openingBalance: '350000',
    openingDate: daysAgo(30),
    color: '#6d28d9',
  });
  const wallet = await accounts.create(u, {
    name: 'Mercado Pago',
    type: 'WALLET',
    institution: 'Mercado Pago',
    openingDate: daysAgo(30),
    color: '#0ea5e9',
  });
  const card = await accounts.create(u, {
    name: 'Visa Brubank',
    type: 'CREDIT_CARD',
    institution: 'Brubank',
    creditLimit: '500000',
    openingDate: daysAgo(30),
    color: '#334155',
  });

  const cats = await tx.categories(u, 'EXPENSE');
  const c = (slug: string) => cats.find((x) => x.slug === slug)!.id;
  const incomeCats = await tx.categories(u, 'INCOME');

  await tx.createIncome(u, {
    accountId: bank.id,
    amount: '850000',
    description: 'Sueldo',
    date: daysAgo(25),
    categoryId: incomeCats.find((x) => x.slug === 'SUELDO')!.id,
  });
  await accounts.transfer(u, {
    fromAccountId: cash.id,
    toAccountId: bank.id,
    amount: '50000',
    date: daysAgo(20),
  });
  await accounts.transfer(u, {
    fromAccountId: bank.id,
    toAccountId: wallet.id,
    amount: '60000',
    date: daysAgo(18),
  });
  await tx.createExpense(u, {
    accountId: cash.id,
    total: '25000',
    merchant: 'Almacén Don José',
    description: 'Compra semanal',
    date: daysAgo(15),
    lines: [
      { categoryId: c('ALMACEN'), amount: '12000' },
      { categoryId: c('COMIDA'), amount: '8000' },
      { categoryId: c('LIMPIEZA'), remainder: true },
    ],
  });
  await tx.createExpense(u, {
    accountId: card.id,
    total: '12500',
    description: 'Spotify + ChatGPT',
    date: daysAgo(12),
    lines: [{ categoryId: c('SUSCRIPCIONES'), amount: '12500' }],
  });
  await tx.createExpense(u, {
    accountId: wallet.id,
    total: '18400',
    description: 'Supermercado',
    date: daysAgo(9),
    lines: [
      { categoryId: c('COMIDA'), percentage: '70' },
      { categoryId: c('HOGAR'), remainder: true },
    ],
  });
  await tx.createExpense(u, {
    accountId: bank.id,
    total: '42000',
    description: 'Internet + luz',
    date: daysAgo(6),
    lines: [{ categoryId: c('SERVICIOS'), amount: '42000' }],
  });
  await tx.createExpense(u, {
    accountId: cash.id,
    total: '3500',
    description: 'Kiosco',
    date: daysAgo(3),
  });
  await accounts.transfer(u, {
    fromAccountId: bank.id,
    toAccountId: card.id,
    amount: '12500',
    description: 'Pago tarjeta',
    date: daysAgo(2),
  });
  await rec.reconcile(u, {
    accountId: cash.id,
    observedBalance: '118000',
    reason: 'Gastos chicos no registrados',
    asOf: daysAgo(1),
  });

  log.log(`Listo: ${EMAIL} / demo1234 con 4 cuentas y movimientos de ejemplo.`);
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
