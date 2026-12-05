/**
 * Invariantes financieras verificadas contra PostgreSQL real (base wallet_test).
 * Ejecutar: npm run db:up && npm run test:e2e
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { LedgerService } from 'src/ledger/ledger.service';
import { LegacyBridgeService } from 'src/ledger/legacy-bridge.service';
import { money } from 'src/ledger/money';
import { PrismaService } from 'src/prisma/prisma.service';
import { migrateUser } from 'src/scripts/migrate-legacy-to-ledger';

let app: INestApplication;
let prisma: PrismaService;
const userIds: string[] = [];

interface Session {
  userId: string;
  token: string;
  get: (url: string) => request.Test;
  post: (
    url: string,
    body?: object,
    headers?: Record<string, string>,
  ) => request.Test;
  put: (url: string, body: object) => request.Test;
  del: (url: string) => request.Test;
}

async function newUser(): Promise<Session> {
  const email = `t-${randomUUID()}@test.dev`;
  const http = request(app.getHttpServer());
  const reg = await http
    .post('/auth/register')
    .send({ email, password: 'secreto123', name: 'Test' });
  expect(reg.status).toBe(201);
  expect(reg.body.password).toBeUndefined();
  const login = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ email, password: 'secreto123' })
    .expect(201);
  const token = login.body.accessToken as string;
  userIds.push(reg.body.id);
  const h = { Authorization: `Bearer ${token}` };
  return {
    userId: reg.body.id,
    token,
    get: (url) => request(app.getHttpServer()).get(url).set(h),
    post: (url, body = {}, headers = {}) =>
      request(app.getHttpServer())
        .post(url)
        .set({ ...h, ...headers })
        .send(body),
    put: (url, body) => request(app.getHttpServer()).put(url).set(h).send(body),
    del: (url) => request(app.getHttpServer()).delete(url).set(h),
  };
}

async function account(
  s: Session,
  name: string,
  type = 'CASH',
  openingBalance = '0',
) {
  const r = await s
    .post('/accounts', { name, type, openingBalance })
    .expect(201);
  return r.body.id as string;
}
async function balance(s: Session, id: string) {
  return (await s.get(`/accounts/${id}`).expect(200)).body.balance as string;
}
async function netWorth(s: Session) {
  const r = await s.get('/accounts/summary').expect(200);
  const rows = r.body as { currency: string; netWorth: string }[];
  return rows.find((x) => x.currency === 'ARS')?.netWorth ?? '0.00';
}
async function categoryId(s: Session, slug: string, kind = 'EXPENSE') {
  const r = await s.get(`/categories?kind=${kind}`).expect(200);
  const cats = r.body as { id: string; slug: string }[];
  return cats.find((c) => c.slug === slug)!.id;
}
const PERIOD = () =>
  `from=${new Date(Date.now() - 86_400_000 * 365).toISOString()}&to=${new Date(Date.now() + 60_000).toISOString()}`;
async function spending(s: Session) {
  const r = await s
    .get(`/reports/spending-by-category?${PERIOD()}`)
    .expect(200);
  const rows = r.body as { category: { slug: string }; total: string }[];
  return Object.fromEntries(
    rows.map((x) => [x.category.slug, x.total]),
  ) as Record<string, string>;
}

beforeAll(async () => {
  const mod = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = mod.createNestApplication();
  configureApp(app);
  // Un servidor real escuchando: evita que supertest abra un puerto por request.
  await app.listen(0);
  prisma = app.get(PrismaService);
});

afterAll(async () => {
  // Invariante global: todo asiento de los usuarios de test suma 0 por moneda.
  const unbalanced = await prisma.$queryRaw<{ entryId: string }[]>`
    SELECT p."entryId" FROM "Posting" p JOIN "JournalEntry" e ON e.id = p."entryId"
    WHERE e."userId" = ANY(${userIds}) GROUP BY p."entryId", p.currency HAVING sum(p.amount) <> 0`;
  expect(unbalanced).toEqual([]);
  await app.close();
});

describe('Transferencias internas', () => {
  it('mueven dinero sin cambiar el patrimonio ni generar ingresos/gastos', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '200000');
    const bank = await account(s, 'Brubank', 'BANK', '0');
    const before = await netWorth(s);

    await s
      .post('/transfers', {
        fromAccountId: cash,
        toAccountId: bank,
        amount: '50000',
      })
      .expect(201);

    expect(await balance(s, cash)).toBe('150000.00');
    expect(await balance(s, bank)).toBe('50000.00');
    expect(await netWorth(s)).toBe(before);
    expect(await spending(s)).toEqual({});
  });

  it('la comisión es el único gasto y reduce el patrimonio exactamente', async () => {
    const s = await newUser();
    const a = await account(s, 'A', 'BANK', '1000');
    const b = await account(s, 'B', 'WALLET');
    await s
      .post('/transfers', {
        fromAccountId: a,
        toAccountId: b,
        amount: '500',
        fee: '2.50',
      })
      .expect(201);
    expect(await balance(s, a)).toBe('497.50');
    expect(await netWorth(s)).toBe('997.50');
    expect(await spending(s)).toEqual({ FEES: '2.50' });
  });

  it('son idempotentes aun con reintentos concurrentes', async () => {
    const s = await newUser();
    const a = await account(s, 'A', 'BANK', '1000');
    const b = await account(s, 'B', 'WALLET');
    const key = `retry-${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        s.post(
          '/transfers',
          { fromAccountId: a, toAccountId: b, amount: '100' },
          { 'Idempotency-Key': key },
        ),
      ),
    );
    results.forEach((r) => expect(r.status).toBe(201));
    expect(new Set(results.map((r) => r.body.id as string)).size).toBe(1);
    expect(await balance(s, a)).toBe('900.00');
    expect(await balance(s, b)).toBe('100.00');
  });

  it('rechazan origen = destino', async () => {
    const s = await newUser();
    const a = await account(s, 'A', 'BANK', '10');
    await s
      .post('/transfers', { fromAccountId: a, toAccountId: a, amount: '1' })
      .expect(400);
  });
});

describe('Ahorros en dólares y cambio de moneda', () => {
  it('vender dólares de un ahorro: USD sale, ARS entra, sin ingreso ni gasto', async () => {
    const s = await newUser();
    const usd = (
      await s
        .post('/accounts', {
          name: 'Colchón USD',
          type: 'SAVINGS',
          currency: 'USD',
          openingBalance: '1000',
        })
        .expect(201)
    ).body.id as string;
    const pesos = await account(s, 'Brubank', 'BANK', '0');

    // Sin toAmount entre monedas distintas → error claro.
    await s
      .post('/transfers', {
        fromAccountId: usd,
        toAccountId: pesos,
        amount: '100',
      })
      .expect(400);

    const r = await s
      .post('/transfers', {
        fromAccountId: usd,
        toAccountId: pesos,
        amount: '100',
        toAmount: '121000',
      })
      .expect(201);
    expect(r.body.currency).toBe('USD');
    expect(r.body.total).toBe('100.00');

    expect(await balance(s, usd)).toBe('900.00');
    expect(await balance(s, pesos)).toBe('121000.00');
    expect(await spending(s)).toEqual({});
    const lines = (await s.get('/reports/lines').expect(200)).body as unknown[];
    expect(lines).toEqual([]);

    // El disponible (sin ahorros) solo ve la cuenta en pesos.
    const nw = (
      await s.get('/reports/net-worth?months=1&scope=spendable').expect(200)
    ).body as { netWorth: string }[];
    expect(nw.at(-1)!.netWorth).toBe('121000.00');
  });

  it('USDT ↔ pesos ↔ dólares: transferencias reales en ambos sentidos', async () => {
    const s = await newUser();
    const create = async (name: string, currency: string, opening: string) =>
      (
        await s
          .post('/accounts', {
            name,
            type: 'SAVINGS',
            currency,
            openingBalance: opening,
          })
          .expect(201)
      ).body as { id: string; currency: string; balance: string };
    const usdt = await create('Binance', 'USDT', '250.5');
    expect(usdt.currency).toBe('USDT');
    expect(usdt.balance).toBe('250.50');
    const usd = await create('Dólares', 'USD', '0');
    const pesos = await account(s, 'Mercado Pago', 'WALLET', '200000');

    // Vender 100 USDT a $1.766 → entran $176.600.
    await s
      .post('/transfers', {
        fromAccountId: usdt.id,
        toAccountId: pesos,
        amount: '100',
        toAmount: '176600',
      })
      .expect(201);
    // Comprar USDT con pesos: $50.000 → 28,30 USDT.
    await s
      .post('/transfers', {
        fromAccountId: pesos,
        toAccountId: usdt.id,
        amount: '50000',
        toAmount: '28.30',
      })
      .expect(201);
    // USDT → USD (sin pesos de por medio).
    await s
      .post('/transfers', {
        fromAccountId: usdt.id,
        toAccountId: usd.id,
        amount: '50',
        toAmount: '49.50',
      })
      .expect(201);

    expect(await balance(s, usdt.id)).toBe('128.80');
    expect(await balance(s, pesos)).toBe('326600.00');
    expect(await balance(s, usd.id)).toBe('49.50');
    expect(await spending(s)).toEqual({});

    // Moneda no soportada → 400.
    await s
      .post('/accounts', { name: 'X', type: 'CASH', currency: 'BTCX' })
      .expect(400);
  });

  it('el flujo de caja se puede pedir por moneda', async () => {
    const s = await newUser();
    const usd = (
      await s
        .post('/accounts', {
          name: 'Cuenta USD',
          type: 'BANK',
          currency: 'USD',
        })
        .expect(201)
    ).body.id as string;
    await s
      .post('/transactions/incomes', {
        accountId: usd,
        amount: '500',
        description: 'Freelance',
      })
      .expect(201);
    const ars = (await s.get('/reports/cash-flow?months=1').expect(200)).body;
    const inUsd = (
      await s.get('/reports/cash-flow?months=1&currency=USD').expect(200)
    ).body;
    expect(ars[0].income).toBe('0.00');
    expect(inUsd[0].income).toBe('500.00');
  });
});

describe('Edición, archivo y eliminación de cuentas', () => {
  it('renombra y rechaza nombres duplicados con un mensaje claro', async () => {
    const s = await newUser();
    const a = await account(s, 'Brubak', 'BANK', '10');
    await account(s, 'Lemon', 'WALLET');
    const r = await request(app.getHttpServer())
      .patch(`/accounts/${a}`)
      .set({ Authorization: `Bearer ${s.token}` })
      .send({ name: 'Brubank', color: '#6d28d9' })
      .expect(200);
    expect(r.body).toMatchObject({
      name: 'Brubank',
      color: '#6d28d9',
      balance: '10.00',
    });
    const dup = await request(app.getHttpServer())
      .patch(`/accounts/${a}`)
      .set({ Authorization: `Bearer ${s.token}` })
      .send({ name: 'Lemon' })
      .expect(409);
    expect(dup.body.message).toContain('Lemon');
  });

  it('elimina una cuenta sin movimientos (incluido su saldo inicial) sin desbalancear nada', async () => {
    const s = await newUser();
    const a = await account(s, 'Creada por error', 'CASH', '5000');
    const keep = await account(s, 'Efectivo', 'CASH', '100');
    expect(await netWorth(s)).toBe('5100.00');
    await s.del(`/accounts/${a}`).expect(200);
    await s.get(`/accounts/${a}`).expect(404);
    expect(await netWorth(s)).toBe('100.00');
    expect(await balance(s, keep)).toBe('100.00');
  });

  it('no elimina una cuenta con movimientos: hay que archivarla, y solo con saldo 0', async () => {
    const s = await newUser();
    const a = await account(s, 'Banco viejo', 'BANK', '1000');
    const b = await account(s, 'Banco nuevo', 'BANK');
    await s
      .post('/transactions/expenses', {
        accountId: a,
        total: '100',
        description: 'x',
      })
      .expect(201);

    const list = (await s.get('/accounts').expect(200)).body as {
      id: string;
      movements: number;
    }[];
    expect(list.find((x) => x.id === a)?.movements).toBe(1);

    const del = await s.del(`/accounts/${a}`).expect(409);
    expect(del.body).toMatchObject({ code: 'HAS_MOVEMENTS', movements: 1 });

    const patch = (body: object) =>
      request(app.getHttpServer())
        .patch(`/accounts/${a}`)
        .set({ Authorization: `Bearer ${s.token}` })
        .send(body);
    const arch = await patch({ isActive: false }).expect(409);
    expect(arch.body.code).toBe('BALANCE_NOT_ZERO');

    await s
      .post('/transfers', { fromAccountId: a, toAccountId: b, amount: '900' })
      .expect(201);
    await patch({ isActive: false }).expect(200);
    const active = (await s.get('/accounts').expect(200)).body as {
      id: string;
    }[];
    expect(active.map((x) => x.id)).not.toContain(a);
    // El historial sigue intacto y se puede reactivar.
    expect(await balance(s, a)).toBe('0.00');
    await patch({ isActive: true }).expect(200);
  });

  it('otro usuario no puede editar ni eliminar la cuenta', async () => {
    const v = await newUser();
    const x = await newUser();
    const a = await account(v, 'Mía', 'CASH');
    await request(app.getHttpServer())
      .patch(`/accounts/${a}`)
      .set({ Authorization: `Bearer ${x.token}` })
      .send({ name: 'hack' })
      .expect(404);
    await x.del(`/accounts/${a}`).expect(404);
  });
});

describe('Compras multicategoría', () => {
  it('conservan el total, debitan la cuenta una sola vez y distribuyen en reportes', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '100000');
    const [alm, com, lim] = await Promise.all(
      ['ALMACEN', 'COMIDA', 'LIMPIEZA'].map((c) => categoryId(s, c)),
    );
    const r = await s
      .post('/transactions/expenses', {
        accountId: cash,
        total: '25000',
        description: 'Almacén',
        lines: [
          { categoryId: alm, amount: '12000' },
          { categoryId: com, amount: '8000' },
          { categoryId: lim, remainder: true },
        ],
      })
      .expect(201);

    expect(r.body.accounts).toEqual([{ accountId: cash, amount: '-25000.00' }]);
    const postings = await prisma.posting.findMany({
      where: { entryId: r.body.id },
    });
    expect(postings.filter((p) => p.amount.lt(0))).toHaveLength(1);
    expect(await balance(s, cash)).toBe('75000.00');
    expect(await spending(s)).toEqual({
      ALMACEN: '12000.00',
      COMIDA: '8000.00',
      LIMPIEZA: '5000.00',
    });
  });

  it('rechazan partidas que no suman el total', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '100');
    const com = await categoryId(s, 'COMIDA');
    const r = await s
      .post('/transactions/expenses', {
        accountId: cash,
        total: '100',
        description: 'x',
        lines: [{ categoryId: com, amount: '60' }],
      })
      .expect(400);
    expect(r.body).toMatchObject({ code: 'TOTAL_MISMATCH', pending: '40.00' });
    expect(await balance(s, cash)).toBe('100.00');
  });

  it('editar no duplica: un solo gasto vigente y reportes corregidos', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '1000');
    const com = await categoryId(s, 'COMIDA');
    const lim = await categoryId(s, 'LIMPIEZA');
    const created = await s
      .post('/transactions/expenses', {
        accountId: cash,
        total: '300',
        description: 'Súper',
        lines: [{ categoryId: com, amount: '300' }],
      })
      .expect(201);
    await s
      .put(`/transactions/expenses/${created.body.id}`, {
        accountId: cash,
        total: '250',
        description: 'Súper',
        lines: [
          { categoryId: com, amount: '200' },
          { categoryId: lim, amount: '50' },
        ],
      })
      .expect(200);

    const list = await s.get('/transactions?type=EXPENSE').expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(await balance(s, cash)).toBe('750.00');
    expect(await spending(s)).toEqual({ COMIDA: '200.00', LIMPIEZA: '50.00' });
    // El original quedó anulado y auditado.
    const audit = await prisma.auditLog.findFirst({
      where: { userId: s.userId, action: 'ENTRY_EDITED' },
    });
    expect(audit).not.toBeNull();
  });

  it('sin desglose queda "Sin clasificar" y para revisar, no en "Otros"', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '100');
    const r = await s
      .post('/transactions/expenses', {
        accountId: cash,
        total: '40',
        description: 'Kiosco',
      })
      .expect(201);
    expect(r.body.needsReview).toBe(true);
    expect(await spending(s)).toEqual({ UNCATEGORIZED: '40.00' });
  });

  it('20 compras concurrentes dejan un saldo exacto', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '1000');
    const com = await categoryId(s, 'COMIDA');
    await Promise.all(
      Array.from({ length: 20 }, () =>
        s
          .post('/transactions/expenses', {
            accountId: cash,
            total: '0.10',
            description: 'chicle',
            lines: [{ categoryId: com, amount: '0.10' }],
          })
          .expect(201),
      ),
    );
    expect(await balance(s, cash)).toBe('998.00');
  });
});

describe('Tarjeta de crédito (pasivo)', () => {
  it('el consumo cuenta como gasto una vez; el pago de la tarjeta no es gasto', async () => {
    const s = await newUser();
    const bank = await account(s, 'Brubank', 'BANK', '50000');
    const card = await account(s, 'Visa', 'CREDIT_CARD');
    const sus = await categoryId(s, 'SUSCRIPCIONES');
    await s
      .post('/transactions/expenses', {
        accountId: card,
        total: '10000',
        description: 'ChatGPT',
        lines: [{ categoryId: sus, amount: '10000' }],
      })
      .expect(201);
    let c = (await s.get(`/accounts/${card}`)).body;
    expect(c.debt).toBe('10000.00');
    expect(await balance(s, bank)).toBe('50000.00');
    expect(await netWorth(s)).toBe('40000.00');

    await s
      .post('/transfers', {
        fromAccountId: bank,
        toAccountId: card,
        amount: '10000',
      })
      .expect(201);
    c = (await s.get(`/accounts/${card}`)).body;
    expect(c.debt).toBe('0.00');
    expect(await balance(s, bank)).toBe('40000.00');
    expect(await netWorth(s)).toBe('40000.00');
    expect(await spending(s)).toEqual({ SUSCRIPCIONES: '10000.00' });
  });
});

describe('Conciliación', () => {
  it('ajusta el saldo sin crear gasto de consumo, queda en el informe y es reversible', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '150000');
    const spendingBefore = await spending(s);

    const pre = await s
      .get(`/reconciliations/preview?accountId=${cash}&observedBalance=138000`)
      .expect(200);
    expect(pre.body.difference).toBe('-12000.00');

    const rec = await s
      .post('/reconciliations', {
        accountId: cash,
        observedBalance: '138000',
        reason: 'No lo encuentro',
      })
      .expect(201);
    expect(rec.body).toMatchObject({
      status: 'ADJUSTED',
      computedBalance: '150000.00',
      difference: '-12000.00',
    });
    expect(await balance(s, cash)).toBe('138000.00');
    expect(await spending(s)).toEqual(spendingBefore);

    const entry = await prisma.journalEntry.findUnique({
      where: { id: rec.body.adjustmentEntryId },
    });
    expect(entry?.type).toBe('RECONCILIATION_ADJUSTMENT');

    const report = await s
      .get(`/reconciliations/report/unexplained?${PERIOD()}`)
      .expect(200);
    expect(report.body[0]).toMatchObject({
      netDifference: '-12000.00',
      adjustments: 1,
    });

    // Repetir la misma conciliación no genera otro ajuste.
    const again = await s
      .post('/reconciliations', { accountId: cash, observedBalance: '138000' })
      .expect(201);
    expect(again.body.status).toBe('BALANCED');

    await s.post(`/reconciliations/${rec.body.id}/reverse`).expect(201);
    expect(await balance(s, cash)).toBe('150000.00');
    await s.post(`/reconciliations/${rec.body.id}/reverse`).expect(409);
    // Un ajuste no se anula por la vía de transacciones comunes.
    await s.del(`/transactions/${rec.body.adjustmentEntryId}`).expect(400);
  });

  it('conciliaciones concurrentes convergen al saldo observado', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '1000');
    const rs = await Promise.all(
      Array.from({ length: 5 }, () =>
        s.post('/reconciliations', { accountId: cash, observedBalance: '900' }),
      ),
    );
    rs.forEach((r) => expect(r.status).toBe(201));
    expect(rs.filter((r) => r.body.status === 'ADJUSTED')).toHaveLength(1);
    expect(await balance(s, cash)).toBe('900.00');
  });

  it('en tarjetas se concilia la deuda real', async () => {
    const s = await newUser();
    const card = await account(s, 'Visa', 'CREDIT_CARD', '5000');
    const rec = await s
      .post('/reconciliations', { accountId: card, observedBalance: '5300' })
      .expect(201);
    expect(rec.body).toMatchObject({
      computedBalance: '5000.00',
      difference: '300.00',
    });
    expect((await s.get(`/accounts/${card}`)).body.debt).toBe('5300.00');
  });
});

describe('Aislamiento entre usuarios', () => {
  it('un usuario no puede leer ni mover cuentas de otro', async () => {
    const victim = await newUser();
    const attacker = await newUser();
    const vAcc = await account(victim, 'Ahorros', 'SAVINGS', '1000');
    const aAcc = await account(attacker, 'Mía', 'CASH');
    await attacker.get(`/accounts/${vAcc}`).expect(404);
    await attacker.get(`/accounts/${vAcc}/movements`).expect(404);
    await attacker
      .post('/transfers', {
        fromAccountId: vAcc,
        toAccountId: aAcc,
        amount: '1000',
      })
      .expect(404);
    await attacker
      .post('/transactions/expenses', {
        accountId: vAcc,
        total: '1',
        description: 'x',
      })
      .expect(404);
    await attacker
      .post('/reconciliations', { accountId: vAcc, observedBalance: '0' })
      .expect(404);
    const vCat = await categoryId(victim, 'COMIDA');
    await attacker
      .post('/transactions/expenses', {
        accountId: aAcc,
        total: '1',
        description: 'x',
        lines: [{ categoryId: vCat, amount: '1' }],
      })
      .expect(404);
    expect(await balance(victim, vAcc)).toBe('1000.00');
  });

  it('endpoints legacy de ingresos verifican propiedad', async () => {
    const victim = await newUser();
    const attacker = await newUser();
    const s = await victim.post('/sueldos/agregar', { monto: 100 }).expect(201);
    await attacker
      .put('/sueldos/actualizar', { sueldoId: s.body.id, monto: 1 })
      .expect(404);
    await request(app.getHttpServer())
      .delete('/sueldos/eliminar')
      .set({ Authorization: `Bearer ${attacker.token}` })
      .send({ sueldoId: s.body.id })
      .expect(404);
    await request(app.getHttpServer())
      .post('/auth/tokens')
      .send({ userId: victim.userId, email: 'x' })
      .expect(404);
  });
});

describe('Invariantes en la base de datos', () => {
  it('rechaza un asiento desbalanceado aunque se saltee el servicio', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '10');
    const la = await prisma.ledgerAccount.findFirstOrThrow({
      where: { financialAccountId: cash },
    });
    await expect(
      prisma.journalEntry.create({
        data: {
          userId: s.userId,
          type: 'EXPENSE',
          date: new Date(),
          description: 'hack',
          postings: {
            create: [
              { ledgerAccountId: la.id, amount: money('-5'), currency: 'ARS' },
              { ledgerAccountId: la.id, amount: money('4'), currency: 'ARS' },
            ],
          },
        },
      }),
    ).rejects.toThrow(/LEDGER_UNBALANCED/);
    expect(await balance(s, cash)).toBe('10.00');
  });

  it('los postings son inmutables', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '10');
    const p = await prisma.posting.findFirstOrThrow({
      where: { ledgerAccount: { financialAccountId: cash } },
    });
    await expect(
      prisma.posting.update({
        where: { id: p.id },
        data: { description: 'x' },
      }),
    ).rejects.toThrow(/LEDGER_IMMUTABLE/);
  });
});

describe('Líneas para dashboard (/reports/lines)', () => {
  it('incluye ingresos, gastos y comisiones; excluye transferencias, saldos iniciales, ajustes y anulados', async () => {
    const s = await newUser();
    const cash = await account(s, 'Efectivo', 'CASH', '100000');
    const bank = await account(s, 'Banco', 'BANK', '0');
    const [com, lim] = await Promise.all([
      categoryId(s, 'COMIDA'),
      categoryId(s, 'LIMPIEZA'),
    ]);
    const sueldo = await categoryId(s, 'SUELDO', 'INCOME');

    await s
      .post('/transactions/incomes', {
        accountId: bank,
        amount: '500000',
        description: 'Sueldo',
        categoryId: sueldo,
      })
      .expect(201);
    await s
      .post('/transactions/expenses', {
        accountId: cash,
        total: '3000',
        description: 'Súper',
        lines: [
          { categoryId: com, amount: '2000' },
          { categoryId: lim, remainder: true },
        ],
      })
      .expect(201);
    const voided = await s
      .post('/transactions/expenses', {
        accountId: cash,
        total: '999',
        description: 'error',
        lines: [{ categoryId: com, amount: '999' }],
      })
      .expect(201);
    await s.del(`/transactions/${voided.body.id}`).expect(200);
    await s
      .post('/transfers', {
        fromAccountId: bank,
        toAccountId: cash,
        amount: '1000',
        fee: '10',
      })
      .expect(201);
    await s
      .post('/reconciliations', { accountId: cash, observedBalance: '1' })
      .expect(201);

    const r = await s.get('/reports/lines').expect(200);
    const rows = r.body as {
      kind: string;
      amount: string;
      category: { slug: string };
      accountName: string;
      splitCount: number;
    }[];
    const summary = rows
      .map(
        (x) =>
          `${x.kind}:${x.category.slug}:${x.amount}:${x.accountName}:${x.splitCount}`,
      )
      .sort();
    expect(summary).toEqual([
      'EXPENSE:COMIDA:2000.00:Efectivo:2',
      'EXPENSE:FEES:10.00:Banco:1',
      'EXPENSE:LIMPIEZA:1000.00:Efectivo:2',
      'INCOME:SUELDO:500000.00:Banco:1',
    ]);
  });
});

describe('Puente y migración legacy', () => {
  it('los endpoints viejos escriben en el ledger dentro de la misma transacción', async () => {
    const s = await newUser();
    await s.post('/sueldos/agregar', { monto: 500000.1 }).expect(201);
    const g = await s
      .post('/gastos', {
        descripcion: 'Súper',
        monto: 1234.56,
        categoria: 'COMIDA',
      })
      .expect(201);
    await s.put(`/gastos/update/${g.body.id}`, { monto: 2000 }).expect(200);
    const accs = (await s.get('/accounts').expect(200)).body;
    expect(accs).toHaveLength(1);
    expect(accs[0]).toMatchObject({
      name: 'Cuenta principal',
      balance: '498000.10',
    });
    await s.del(`/gastos/delete/${g.body.id}`).expect(200);
    expect(await balance(s, accs[0].id)).toBe('500000.10');
  });

  it('un usuario sin datos legacy no recibe una cuenta vacía', async () => {
    const s = await newUser();
    const r = await migrateUser(
      prisma,
      app.get(LedgerService),
      app.get(LegacyBridgeService),
      s.userId,
      true,
    );
    expect(r.ok).toBe(true);
    expect(
      await prisma.financialAccount.count({ where: { userId: s.userId } }),
    ).toBe(0);
  });

  it('migra datos existentes: dry-run sin cambios, verificación exacta e idempotencia', async () => {
    const s = await newUser();
    const ledger = app.get(LedgerService);
    const bridge = app.get(LegacyBridgeService);
    // Filas legacy creadas directamente (como están hoy en producción), con floats.
    await prisma.sueldo.createMany({
      data: [
        { userId: s.userId, monto: 0.1 },
        { userId: s.userId, monto: 0.2, tipo: 'FREELANCE' },
        { userId: s.userId, monto: 300000 },
      ],
    });
    await prisma.gasto.createMany({
      data: [
        {
          userId: s.userId,
          monto: 1234.565,
          descripcion: 'redondeo',
          categoria: 'COMIDA',
        },
        { userId: s.userId, monto: 99.99, descripcion: 'sin categoría' },
        {
          userId: s.userId,
          monto: 50,
          descripcion: 'mock viejo',
          categoria: 'TRANSPORTE',
        },
        { userId: s.userId, monto: 0, descripcion: 'cero' },
      ],
    });

    const dry = await migrateUser(prisma, ledger, bridge, s.userId, false);
    expect(dry.ok).toBe(true);
    expect(
      await prisma.journalEntry.count({ where: { userId: s.userId } }),
    ).toBe(0);

    const applied = await migrateUser(prisma, ledger, bridge, s.userId, true);
    expect(applied).toMatchObject({
      ok: true,
      gastosPosted: 3,
      sueldosPosted: 3,
    });
    expect(applied.skipped).toHaveLength(1);
    // 0.10 + 0.20 + 300000 − 1234.57 − 99.99 − 50 = 298615.74
    expect(applied.ledgerBalance).toBe('298615.74');
    expect(await spending(s)).toEqual({
      COMIDA: '1234.57',
      UNCATEGORIZED: '99.99',
      TRANSPORTE: '50.00',
    });

    // Anular un movimiento migrado desde la app nueva y re-ejecutar: no se recrea.
    const migrated = await prisma.journalEntry.findFirstOrThrow({
      where: {
        userId: s.userId,
        legacyGastoId: { not: null },
        description: 'mock viejo',
      },
    });
    await s.del(`/transactions/${migrated.id}`).expect(200);
    const rerun = await migrateUser(prisma, ledger, bridge, s.userId, true);
    expect(rerun).toMatchObject({ gastosPosted: 0, sueldosPosted: 0 });
  });
});
