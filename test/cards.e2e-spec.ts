/**
 * Tarjetas de crédito y cuotas contra PostgreSQL real (base wallet_test).
 * Ejecutar: npm run test:e2e
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { addMonths } from 'src/cards/installments.math';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReportsService } from 'src/reports/reports.service';

let app: INestApplication;
let prisma: PrismaService;
let reports: ReportsService;
const userIds: string[] = [];

type Http = (url: string, body?: object) => request.Test;
interface Session {
  get: (url: string) => request.Test;
  post: Http;
  put: Http;
  patch: Http;
  del: (url: string) => request.Test;
}

async function newUser(): Promise<Session> {
  const email = `c-${randomUUID()}@test.dev`;
  const reg = await request(app.getHttpServer())
    .post('/auth/register')
    .send({ email, password: 'secreto123', name: 'Test' })
    .expect(201);
  userIds.push(reg.body.id);
  const login = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ email, password: 'secreto123' })
    .expect(201);
  const h = { Authorization: `Bearer ${login.body.accessToken}` };
  const srv = () => request(app.getHttpServer());
  return {
    get: (u) => srv().get(u).set(h),
    post: (u, b = {}) => srv().post(u).set(h).send(b),
    put: (u, b = {}) => srv().put(u).set(h).send(b),
    patch: (u, b = {}) => srv().patch(u).set(h).send(b),
    del: (u) => srv().delete(u).set(h),
  };
}

async function card(s: Session, name = 'Visa') {
  const r = await s
    .post('/accounts', {
      name,
      type: 'CREDIT_CARD',
      closingDay: 25,
      dueDay: 5,
      creditLimit: '1000000',
    })
    .expect(201);
  expect(r.body.closingDay).toBe(25);
  expect(r.body.dueDay).toBe(5);
  return r.body.id as string;
}
async function bank(s: Session, opening = '500000') {
  const r = await s
    .post('/accounts', { name: 'Banco', type: 'BANK', openingBalance: opening })
    .expect(201);
  return r.body.id as string;
}
async function debt(s: Session, id: string) {
  return (await s.get(`/accounts/${id}`).expect(200)).body.debt as string;
}
async function cat(s: Session, slug: string) {
  const r = await s.get('/categories?kind=EXPENSE').expect(200);
  return (r.body as { id: string; slug: string }[]).find(
    (c) => c.slug === slug,
  )!.id;
}
async function spending(s: Session) {
  const from = new Date(Date.now() - 86_400_000 * 365).toISOString();
  const to = new Date(Date.now() + 60_000).toISOString();
  const r = await s
    .get(`/reports/spending-by-category?from=${from}&to=${to}`)
    .expect(200);
  return Object.fromEntries(
    (r.body as { category: { slug: string }; total: string }[]).map((x) => [
      x.category.slug,
      x.total,
    ]),
  );
}
async function statementTotals(s: Session, cardId: string) {
  const r = await s.get(`/cards/${cardId}/statements?months=24`).expect(200);
  return Object.fromEntries(
    (r.body.statements as { month: string; total: string; unpaid: string }[])
      .filter((x) => x.total !== '0.00')
      .map((x) => [x.month, x.unpaid]),
  );
}

beforeAll(async () => {
  const mod = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = mod.createNestApplication();
  configureApp(app);
  await app.listen(0);
  prisma = app.get(PrismaService);
  reports = app.get(ReportsService);
});

afterAll(async () => {
  const unbalanced = await prisma.$queryRaw<{ entryId: string }[]>`
    SELECT p."entryId" FROM "Posting" p JOIN "JournalEntry" e ON e.id = p."entryId"
    WHERE e."userId" = ANY(${userIds}) GROUP BY p."entryId", p.currency HAVING sum(p.amount) <> 0`;
  expect(unbalanced).toEqual([]);
  await app.close();
});

describe('Compra en cuotas con tarjeta', () => {
  it('con interés: deuda por el total, gasto separado en intereses y cronograma de cuotas', async () => {
    const s = await newUser();
    const visa = await card(s);
    const tech = await cat(s, 'TECNOLOGIA');
    const r = await s
      .post('/transactions/expenses', {
        accountId: visa,
        total: '120000',
        description: 'Auriculares',
        lines: [{ categoryId: tech, remainder: true }],
        installments: { count: 6, installmentAmount: '25000' },
      })
      .expect(201);

    expect(await debt(s, visa)).toBe('150000.00');
    expect(await spending(s)).toEqual({
      TECNOLOGIA: '120000.00',
      INTERESES: '30000.00',
    });

    const plans = (await s.get('/cards/plans').expect(200)).body;
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      installmentsCount: 6,
      installmentAmount: '25000.00',
      remainingAmount: '150000.00',
      interest: '30000.00',
    });
    expect(plans[0].rate.monthlyPct).toBeGreaterThan(0);

    const first = plans[0].firstDueMonth as string;
    const totals = await statementTotals(s, visa);
    expect(Object.keys(totals)).toEqual(
      Array.from({ length: 6 }, (_, i) => addMonths(first, i)),
    );
    expect(Object.values(totals).every((v) => v === '25000.00')).toBe(true);

    // La edición trae el plan para reconstruir el formulario.
    const entry = (await s.get(`/transactions/${r.body.id}`).expect(200)).body;
    expect(entry.installmentPlan).toMatchObject({
      count: 6,
      principal: '120000.00',
      totalAmount: '150000.00',
    });
  });

  it('un pago con tarjeta entra en el resumen pero no aparece como plan de cuotas', async () => {
    const s = await newUser();
    const visa = await card(s);
    await s
      .post('/transactions/expenses', {
        accountId: visa,
        total: '8000',
        description: 'Netflix',
      })
      .expect(201);
    expect((await s.get('/cards/plans').expect(200)).body).toHaveLength(0);
    expect(Object.values(await statementTotals(s, visa))).toEqual(['8000.00']);
  });

  it('rechaza cuotas en una cuenta que no es tarjeta y totales menores al precio', async () => {
    const s = await newUser();
    const cash = (
      await s.post('/accounts', { name: 'Efectivo', type: 'CASH' }).expect(201)
    ).body.id;
    await s
      .post('/transactions/expenses', {
        accountId: cash,
        total: '1000',
        description: 'x',
        installments: { count: 3 },
      })
      .expect(400);
    const visa = await card(s);
    await s
      .post('/transactions/expenses', {
        accountId: visa,
        total: '1000',
        description: 'x',
        installments: { count: 3, totalAmount: '900' },
      })
      .expect(400);
  });

  it('editar cambia el cronograma; anular saca el plan de los resúmenes', async () => {
    const s = await newUser();
    const visa = await card(s);
    const r = await s
      .post('/transactions/expenses', {
        accountId: visa,
        total: '90000',
        description: 'Zapatillas',
        installments: { count: 6 },
      })
      .expect(201);
    const edited = await s
      .put(`/transactions/expenses/${r.body.id}`, {
        accountId: visa,
        total: '90000',
        description: 'Zapatillas',
        installments: { count: 3 },
      })
      .expect(200);
    expect(Object.values(await statementTotals(s, visa))).toEqual([
      '30000.00',
      '30000.00',
      '30000.00',
    ]);
    expect(await debt(s, visa)).toBe('90000.00');

    await s.del(`/transactions/${edited.body.id}`).expect(200);
    expect(await statementTotals(s, visa)).toEqual({});
    expect(await debt(s, visa)).toBe('0.00');
    expect((await s.get('/cards/plans').expect(200)).body).toHaveLength(0);
  });
});

describe('Pago del resumen', () => {
  it('transfiere desde el banco, baja la deuda y marca las cuotas del mes', async () => {
    const s = await newUser();
    const visa = await card(s);
    const banco = await bank(s);
    await s
      .post('/transactions/expenses', {
        accountId: visa,
        total: '60000',
        description: 'Tele',
        installments: { count: 3 },
      })
      .expect(201);
    const plan = (await s.get('/cards/plans').expect(200)).body[0];
    const month = plan.firstDueMonth as string;

    const pay = await s
      .post(`/cards/${visa}/statements/${month}/pay`, { fromAccountId: banco })
      .expect(201);
    expect(pay.body).toMatchObject({
      due: '20000.00',
      paid: '20000.00',
      markedPaid: true,
    });
    expect(await debt(s, visa)).toBe('40000.00');
    expect((await s.get(`/accounts/${banco}`).expect(200)).body.balance).toBe(
      '480000.00',
    );
    // Pagar la tarjeta no es un gasto nuevo.
    expect(await spending(s)).toEqual({ UNCATEGORIZED: '60000.00' });

    const after = (await s.get('/cards/plans').expect(200)).body[0];
    expect(after).toMatchObject({ paidCount: 1, remainingAmount: '40000.00' });
    // Nada más pendiente ese mes: un segundo pago sin importe se rechaza.
    await s
      .post(`/cards/${visa}/statements/${month}/pay`, { fromAccountId: banco })
      .expect(400);

    // Desmarcar vuelve la cuota a pendiente (la transferencia queda).
    await s.del(`/cards/${visa}/statements/${month}/pay`).expect(200);
    expect((await s.get('/cards/plans').expect(200)).body[0].paidCount).toBe(0);
  });

  it('un pago parcial baja la deuda pero no marca el resumen', async () => {
    const s = await newUser();
    const visa = await card(s);
    const banco = await bank(s);
    await s
      .post('/transactions/expenses', {
        accountId: visa,
        total: '60000',
        description: 'Tele',
        installments: { count: 3 },
      })
      .expect(201);
    const month = (await s.get('/cards/plans').expect(200)).body[0]
      .firstDueMonth;
    const pay = await s
      .post(`/cards/${visa}/statements/${month}/pay`, {
        fromAccountId: banco,
        amount: '5000',
      })
      .expect(201);
    expect(pay.body).toMatchObject({ markedPaid: false, partial: true });
    expect(await debt(s, visa)).toBe('55000.00');
  });
});

describe('Cuotas que ya venías pagando', () => {
  it('suman la deuda pendiente sin contar como gasto del mes, y se pueden cancelar', async () => {
    const s = await newUser();
    const visa = await card(s);
    const next = reports.currentMonth();
    const r = await s
      .post('/cards/plans/existing', {
        accountId: visa,
        description: 'Heladera',
        installmentsCount: 12,
        installmentAmount: '10000',
        paidCount: 3,
        nextDueMonth: next,
      })
      .expect(201);
    expect(r.body).toMatchObject({
      paidCount: 3,
      remainingAmount: '90000.00',
      origin: 'EXISTING',
    });
    expect(r.body.nextInstallment).toMatchObject({ number: 4, dueMonth: next });
    expect(r.body.lastDueMonth).toBe(addMonths(next, 8));
    expect(await debt(s, visa)).toBe('90000.00');
    expect(await spending(s)).toEqual({});

    await s.del(`/cards/plans/${r.body.id}`).expect(200);
    expect(await debt(s, visa)).toBe('0.00');
    expect((await s.get('/cards/plans').expect(200)).body).toHaveLength(0);
  });

  it('sin registrar deuda (el saldo de la tarjeta ya la incluía) solo arma el cronograma', async () => {
    const s = await newUser();
    const visa = await card(s);
    await s
      .post('/cards/plans/existing', {
        accountId: visa,
        description: 'Celular',
        installmentsCount: 6,
        installmentAmount: '50000',
        paidCount: 0,
        nextDueMonth: reports.currentMonth(),
        registerDebt: false,
      })
      .expect(201);
    expect(await debt(s, visa)).toBe('0.00');
    // Una cuenta sin movimientos reales se puede borrar aunque tenga el plan.
    await s.del(`/accounts/${visa}`).expect(200);
  });
});

describe('Compromisos y disponible para gastar', () => {
  it('libre = ingreso esperado − cuotas del mes − gastado fuera de tarjetas', async () => {
    const s = await newUser();
    const visa = await card(s);
    const banco = await bank(s, '0');
    const cm = reports.currentMonth();
    const prev = addMonths(cm, -1);
    await s
      .post('/transactions/incomes', {
        accountId: banco,
        amount: '1000000',
        description: 'Sueldo',
        date: `${prev}-10T15:00:00Z`,
      })
      .expect(201);
    await s
      .post('/cards/plans/existing', {
        accountId: visa,
        description: 'Notebook',
        installmentsCount: 10,
        installmentAmount: '100000',
        paidCount: 2,
        nextDueMonth: cm,
      })
      .expect(201);
    await s
      .post('/transactions/expenses', {
        accountId: banco,
        total: '50000',
        description: 'Súper',
      })
      .expect(201);

    const c = (await s.get('/cards/commitments?months=12').expect(200)).body;
    expect(c.expectedIncome).toBe('1000000.00');
    expect(c.months[0]).toMatchObject({
      month: cm,
      installments: '100000.00',
      spentOutsideCards: '50000.00',
      free: '850000.00',
      installmentsToIncomePct: 10,
    });
    expect(c.months[1]).toMatchObject({
      installments: '100000.00',
      free: '900000.00',
    });
    expect(c.months[8].installments).toBe('0.00');
    expect(c.lastInstallmentMonth).toBe(addMonths(cm, 7));
  });
});
