/**
 * Análisis financiero contra PostgreSQL real (base wallet_test). Sin internet:
 * en test los datos macro (inflación, MEP) quedan no disponibles.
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
let h: { Authorization: string };
const srv = () => request(app.getHttpServer());

beforeAll(async () => {
  const mod = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = mod.createNestApplication();
  configureApp(app);
  await app.listen(0);
  reports = app.get(ReportsService);
  const email = `a-${randomUUID()}@test.dev`;
  await srv()
    .post('/auth/register')
    .send({ email, password: 'secreto123', name: 'Test' })
    .expect(201);
  const login = await srv()
    .post('/auth/login')
    .send({ email, password: 'secreto123' })
    .expect(201);
  h = { Authorization: `Bearer ${login.body.accessToken}` };
});

afterAll(() => app.close());

/** Mediodía del día 10 de ese mes en Argentina. */
const at = (month: string, day = 10) =>
  `${month}-${String(day).padStart(2, '0')}T15:00:00Z`;

describe('GET /analysis', () => {
  it('tendencias, fijos, desvío por precio y colchón con datos conocidos', async () => {
    const cm = reports.currentMonth();
    const bank = (
      await srv()
        .post('/accounts')
        .set(h)
        .send({ name: 'Banco', type: 'BANK', openingBalance: '900000' })
        .expect(201)
    ).body.id as string;
    const cats = (
      await srv().get('/categories?kind=EXPENSE').set(h).expect(200)
    ).body as { id: string; slug: string }[];
    const cat = (slug: string) => cats.find((c) => c.slug === slug)!.id;

    // 4 meses cerrados: sueldo 1.000.000, alquiler 300.000 (fijo) y súper.
    // Los 3 primeros: 4 compras de 25.000. El último cerrado: 4 compras de 40.000.
    for (let i = 4; i >= 1; i--) {
      const m = addMonths(cm, -i);
      await srv()
        .post('/transactions/incomes')
        .set(h)
        .send({
          accountId: bank,
          amount: '1000000',
          description: 'Sueldo',
          date: at(m, 1),
        })
        .expect(201);
      await srv()
        .post('/transactions/expenses')
        .set(h)
        .send({
          accountId: bank,
          total: '300000',
          description: 'Alquiler',
          date: at(m, 5),
          lines: [{ categoryId: cat('HOGAR'), remainder: true }],
        })
        .expect(201);
      const ticket = i === 1 ? '40000' : '25000';
      for (const d of [8, 15, 22, 28])
        await srv()
          .post('/transactions/expenses')
          .set(h)
          .send({
            accountId: bank,
            total: ticket,
            description: 'Súper',
            date: at(m, d),
            lines: [{ categoryId: cat('ALMACEN'), remainder: true }],
          })
          .expect(201);
    }

    const r = await srv().get('/analysis').set(h).expect(200);
    const a = r.body as AnalysisBody;
    const ref = addMonths(cm, -1);
    expect(a.referenceMonth).toBe(ref);
    expect(a.macro.available).toBe(false);
    expect(a.dataQuality.monthsWithData).toBe(4);

    // Ahorro: 3 últimos cerrados gastaron 400k, 400k y 460k sobre 3M de ingreso.
    expect(a.kpis.savingsRate3mPct).toBe(58);
    // Fijos = alquiler + súper (los dos se repiten todos los meses): 420k / 1M.
    expect(a.kpis.fixedToIncomePct).toBe(42);

    // Alquiler y súper aparecen en ≥ 3 meses: los dos son fijos.
    const fixed = a.fixedExpenses.map((f) => f.label).sort();
    expect(fixed).toEqual(['Alquiler', 'Súper']);

    // Almacén: 4 compras de 40.000 vs. 4 de 25.000 → todo el aumento es precio.
    const alm = a.categories.find((c) => c.slug === 'ALMACEN');
    expect(alm).toMatchObject({
      total: '160000.00',
      baseline: '100000.00',
      deltaPct: 60,
      countEffect: '0.00',
      ticketEffect: '60000.00',
      ticketNow: '40000.00',
      ticketBefore: '25000.00',
    });

    // Colchón: 900.000 inicial + 4×(1.000.000 − 400.000) − 60.000 = 3.240.000.
    // Esencial mensual (hogar + almacén, 3 meses): (400k + 400k + 460k) / 3 = 420k.
    expect(a.emergencyFund.liquid).toBe('3240000.00');
    expect(a.emergencyFund.essentialMonthly).toBe('420000.00');
    expect(a.emergencyFund.months).toBe(7.7);

    // Mes actual sin gastos: lo pendiente son los fijos promedio.
    expect(Number(a.projection.pendingFixed)).toBeGreaterThan(300000);
    expect(Number(a.projection.p90)).toBeGreaterThanOrEqual(
      Number(a.projection.p50),
    );
    expect(a.monthly).toHaveLength(12);
    expect(a.weekday).toHaveLength(7);
  });

  it('rechaza un mes con formato inválido', async () => {
    await srv().get('/analysis?month=2026-13').set(h).expect(400);
  });
});
