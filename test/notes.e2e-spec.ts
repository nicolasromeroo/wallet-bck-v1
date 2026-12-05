/**
 * Bitácora contra PostgreSQL real (base wallet_test).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import request from 'supertest';
import type { AnalysisService } from 'src/analysis/analysis.service';

type AnalysisBody = Awaited<ReturnType<AnalysisService['overview']>>;
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { addMonths } from 'src/analysis/analysis.math';
import { ReportsService } from 'src/reports/reports.service';

let app: INestApplication;
let reports: ReportsService;
const srv = () => request(app.getHttpServer());

async function user() {
  const email = `n-${randomUUID()}@test.dev`;
  await srv()
    .post('/auth/register')
    .send({ email, password: 'secreto123', name: 'Test' })
    .expect(201);
  const login = await srv()
    .post('/auth/login')
    .send({ email, password: 'secreto123' })
    .expect(201);
  const h = { Authorization: `Bearer ${login.body.accessToken}` };
  return {
    get: (u: string) => srv().get(u).set(h),
    post: (u: string, b: object = {}) => srv().post(u).set(h).send(b),
    patch: (u: string, b: object) => srv().patch(u).set(h).send(b),
    del: (u: string) => srv().delete(u).set(h),
  };
}
type U = Awaited<ReturnType<typeof user>>;

const at = (month: string, day = 10) =>
  `${month}-${String(day).padStart(2, '0')}T15:00:00Z`;

async function bank(s: U) {
  return (
    await s
      .post('/accounts', {
        name: 'Banco',
        type: 'BANK',
        openingBalance: '5000000',
      })
      .expect(201)
  ).body.id as string;
}
async function expense(
  s: U,
  accountId: string,
  total: string,
  description: string,
  date: string,
  categoryId?: string,
) {
  return (
    await s
      .post('/transactions/expenses', {
        accountId,
        total,
        description,
        date,
        ...(categoryId && { lines: [{ categoryId, remainder: true }] }),
      })
      .expect(201)
  ).body.id as string;
}

beforeAll(async () => {
  const mod = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = mod.createNestApplication();
  configureApp(app);
  await app.listen(0);
  reports = app.get(ReportsService);
});

afterAll(() => app.close());

describe('Bitácora', () => {
  it('CRUD con tipo, fijado y recordatorio como campos reales (y la ruta vieja sigue andando)', async () => {
    const s = await user();
    const r = await s
      .post('/notes/create', {
        title: 'Meta auto',
        description: 'Juntar para el auto',
        kind: 'META',
        pinned: true,
        remindAt: '2026-12-15T15:00:00Z',
      })
      .expect(201);
    expect(r.body).toMatchObject({
      kind: 'META',
      pinned: true,
      remindAt: '2026-12-15T15:00:00.000Z',
    });
    const up = await s
      .patch(`/notes/${r.body.id}`, { remindAt: null, pinned: false })
      .expect(200);
    expect(up.body).toMatchObject({
      remindAt: null,
      pinned: false,
      title: 'Meta auto',
    });
    expect((await s.get('/notes?kind=META').expect(200)).body).toHaveLength(1);
    await s.del(`/notes/${r.body.id}`).expect(200);
    await s.get(`/notes/${r.body.id}`).expect(404);
  });

  it('vincula a un movimiento propio y rechaza uno de otro usuario', async () => {
    const ana = await user();
    const beto = await user();
    const entryAna = await expense(
      ana,
      await bank(ana),
      '1000',
      'Farmacia',
      new Date().toISOString(),
    );
    const r = await ana
      .post('/notes', {
        title: 'Remedio',
        description: 'Antibiótico, una sola vez',
        kind: 'CONTEXTO',
        entityType: 'ENTRY',
        entityId: entryAna,
      })
      .expect(201);
    expect(r.body.entity).toMatchObject({ type: 'ENTRY', id: entryAna });
    expect(r.body.entity.label).toContain('Farmacia');
    await beto
      .post('/notes', {
        title: 'x',
        description: 'x',
        entityType: 'ENTRY',
        entityId: entryAna,
      })
      .expect(404);
    expect(
      (await ana.get(`/notes/entity/ENTRY/${entryAna}`).expect(200)).body,
    ).toHaveLength(1);
  });

  it('solo una nota de contexto sobre un movimiento puede excluirlo de los promedios', async () => {
    const s = await user();
    await s
      .post('/notes', {
        title: 'x',
        description: 'x',
        kind: 'REFLEXION',
        excludeFromStats: true,
      })
      .expect(400);
  });

  it('un gasto extraordinario explicado sale de los desvíos del análisis', async () => {
    const s = await user();
    const acc = await bank(s);
    const cats = (await s.get('/categories?kind=EXPENSE').expect(200)).body as {
      id: string;
      slug: string;
    }[];
    const salud = cats.find((c) => c.slug === 'SALUD')!.id;
    const ref = addMonths(reports.currentMonth(), -1);
    await expense(s, acc, '20000', 'Farmacia', at(ref, 5), salud);
    const big = await expense(
      s,
      acc,
      '500000',
      'Cirugía dental',
      at(ref, 12),
      salud,
    );
    const before = (await s.get('/analysis').expect(200)).body as AnalysisBody;
    expect(before.categories.find((c) => c.slug === 'SALUD')!.total).toBe(
      '520000.00',
    );

    await s
      .post('/notes', {
        title: 'Dentista',
        description: 'Gasto único, no se repite',
        kind: 'CONTEXTO',
        entityType: 'ENTRY',
        entityId: big,
        excludeFromStats: true,
      })
      .expect(201);
    const after = (await s.get('/analysis').expect(200)).body as AnalysisBody;
    expect(after.dataQuality.excludedEntries).toBe(1);
    expect(after.categories.find((c) => c.slug === 'SALUD')!.total).toBe(
      '20000.00',
    );
    // El total del mes no cambia: la plata salió igual.
    const m = after.monthly.find((x) => x.month === ref)!;
    expect(m.expenses).toBe('520000.00');
  });

  it('una decisión se verifica sola contra el ledger', async () => {
    const s = await user();
    const acc = await bank(s);
    const cm = reports.currentMonth();
    const decided = addMonths(cm, -2);
    // 3 meses antes de decidir: gimnasio 30.000 por mes. Después: nada.
    for (const m of [
      addMonths(decided, -3),
      addMonths(decided, -2),
      addMonths(decided, -1),
    ])
      await expense(s, acc, '30000', 'Gimnasio SportClub', at(m));
    const r = await s
      .post('/notes', {
        title: 'Dejo el gimnasio',
        description: 'Entreno en la plaza',
        kind: 'DECISION',
        decidedAt: at(decided, 15),
        reviewAt: at(cm, 1),
        expectedMonthly: '30000',
        trackText: 'gimnasio',
      })
      .expect(201);
    expect(r.body.decision).toMatchObject({
      status: 'OPEN',
      expectedMonthly: '30000.00',
      trackText: 'gimnasio',
    });
    expect(r.body.decision.evaluation).toMatchObject({
      afterMonths: [addMonths(cm, -1)],
      avgBefore: '30000.00',
      avgAfter: '0.00',
      realizedMonthly: '30000.00',
      progressPct: 100,
      totalSaved: '30000.00',
      verdict: 'CUMPLIENDO',
      reviewDue: true,
    });
    const done = await s
      .patch(`/notes/${r.body.id}`, { decisionStatus: 'CONFIRMED' })
      .expect(200);
    expect(done.body.decision.status).toBe('CONFIRMED');
  });

  it('cierre de mes: congela los números y no permite dos para el mismo mes', async () => {
    const s = await user();
    const acc = await bank(s);
    const ref = addMonths(reports.currentMonth(), -1);
    await s
      .post('/transactions/incomes', {
        accountId: acc,
        amount: '800000',
        description: 'Sueldo',
        date: at(ref, 1),
      })
      .expect(201);
    await expense(s, acc, '200000', 'Alquiler', at(ref, 3));
    const draft = (await s.get(`/notes/month-close/${ref}`).expect(200)).body;
    expect(draft).toMatchObject({ month: ref, existingNoteId: null });
    expect(draft.snapshot).toMatchObject({
      income: '800000.00',
      expenses: '200000.00',
      savingsRate: 75,
    });

    const r = await s
      .post('/notes', {
        title: `Cierre`,
        description: 'Bien',
        kind: 'CIERRE_MES',
        month: ref,
      })
      .expect(201);
    expect(r.body.snapshot).toMatchObject({ month: ref, net: '600000.00' });
    await s
      .post('/notes', {
        title: 'otro',
        description: 'x',
        kind: 'CIERRE_MES',
        month: ref,
      })
      .expect(409);
    await s
      .post('/notes', { title: 'x', description: 'x', kind: 'CIERRE_MES' })
      .expect(400);
  });

  it('línea de tiempo: notas + compra en cuotas + cierre pendiente', async () => {
    const s = await user();
    const acc = await bank(s);
    const visa = (
      await s
        .post('/accounts', { name: 'Visa', type: 'CREDIT_CARD' })
        .expect(201)
    ).body.id;
    await expense(
      s,
      acc,
      '1000',
      'Café',
      at(addMonths(reports.currentMonth(), -1)),
    );
    await s
      .post('/transactions/expenses', {
        accountId: visa,
        total: '90000',
        description: 'Tele',
        installments: { count: 3 },
      })
      .expect(201);
    await s.post('/notes', { title: 'Hola', description: 'x' }).expect(201);
    const t = (await s.get('/notes/timeline?months=3').expect(200)).body as {
      type: string;
      event?: { kind: string };
    }[];
    const kinds = t.map((x) => (x.type === 'note' ? 'NOTE' : x.event!.kind));
    expect(kinds).toEqual(
      expect.arrayContaining(['NOTE', 'PLAN_CREATED', 'MONTH_CLOSE_MISSING']),
    );
  });
});
