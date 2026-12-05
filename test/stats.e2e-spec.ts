/**
 * Reemplazo de TensorFlow: las rutas /ml/* siguen respondiendo con la misma forma.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import request from 'supertest';
import type { AnomalyScanResult } from 'src/stats/stats.types';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';

let app: INestApplication;
let auth: { Authorization: string };

beforeAll(async () => {
  const mod = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = mod.createNestApplication();
  configureApp(app);
  await app.listen(0);
  const email = `s-${randomUUID()}@test.dev`;
  await request(app.getHttpServer())
    .post('/auth/register')
    .send({ email, password: 'secreto123', name: 'Test' })
    .expect(201);
  const login = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ email, password: 'secreto123' })
    .expect(201);
  auth = { Authorization: `Bearer ${login.body.accessToken}` };
});

afterAll(() => app.close());

const http = () => request(app.getHttpServer());

describe('/ml sin TensorFlow', () => {
  it('classify usa reglas por palabras clave', async () => {
    const r = await http()
      .post('/ml/classify')
      .set(auth)
      .send({ description: 'Uber al centro' })
      .expect(200);
    expect(r.body).toMatchObject({ categoria: 'UBER', source: 'rules' });
    expect(r.body.allProbabilities.UBER).toBeGreaterThan(0.5);
  });

  it('forecast proyecta con el ritmo diario del ledger', async () => {
    const cash = await http()
      .post('/accounts')
      .set(auth)
      .send({ name: 'Efectivo', type: 'CASH', openingBalance: '100000' })
      .expect(201);
    await http()
      .post('/transactions/expenses')
      .set(auth)
      .send({ accountId: cash.body.id, total: '3000', description: 'Café' })
      .expect(201);
    const r = await http().get('/ml/forecast').set(auth).expect(200);
    expect(r.body.dailyBurnRate).toBeGreaterThan(0);
    expect(r.body.predictedExpense).toBeGreaterThanOrEqual(3000);
    expect(r.body.confidence).toBeGreaterThan(0.29);
    expect(r.body.confidence).toBeLessThanOrEqual(0.95);
  });

  it('anomalies responde con estadística aunque haya pocos datos', async () => {
    const r = await http().get('/ml/anomalies').set(auth).expect(200);
    expect(r.body).toMatchObject({ anomalies: [], source: 'stats' });
    expect(r.body.message).toContain('Necesitás al menos');
  });

  it('anomalías sobre el ledger, y una explicada en la bitácora deja de marcarse', async () => {
    const acc = await http()
      .post('/accounts')
      .set(auth)
      .send({ name: 'Banco', type: 'BANK', openingBalance: '1000000' })
      .expect(201);
    const cats = (
      await http().get('/categories?kind=EXPENSE').set(auth).expect(200)
    ).body as { id: string; slug: string }[];
    const alm = cats.find((c) => c.slug === 'ALMACEN')!.id;
    const day = (d: number) =>
      new Date(Date.now() - d * 86_400_000).toISOString();
    for (const [i, total] of [
      '9800',
      '10100',
      '10000',
      '9900',
      '10200',
      '10050',
      '9950',
      '10000',
    ].entries())
      await http()
        .post('/transactions/expenses')
        .set(auth)
        .send({
          accountId: acc.body.id,
          total,
          description: `Súper ${i}`,
          date: day(30 - i * 3),
          lines: [{ categoryId: alm, remainder: true }],
        })
        .expect(201);
    const big = await http()
      .post('/transactions/expenses')
      .set(auth)
      .send({
        accountId: acc.body.id,
        total: '95000',
        description: 'Compra grande',
        date: day(1),
        lines: [{ categoryId: alm, remainder: true }],
      })
      .expect(201);

    const scan = (await http().get('/ml/anomalies').set(auth).expect(200))
      .body as AnomalyScanResult;
    const hit = scan.anomalies.find((a) => a.gastoId === big.body.id);
    expect(hit).toMatchObject({
      kind: 'monto',
      categoria: 'ALMACEN',
      monto: 95000,
    });
    expect(hit!.reason).toContain('almacén');

    await http()
      .post('/notes')
      .set(auth)
      .send({
        title: 'Compra del mes',
        description: 'Stock por la mudanza',
        kind: 'CONTEXTO',
        entityType: 'ENTRY',
        entityId: big.body.id,
        excludeFromStats: true,
      })
      .expect(201);
    const after = (await http().get('/ml/anomalies').set(auth).expect(200))
      .body as AnomalyScanResult;
    expect(
      after.anomalies.find((a) => a.gastoId === big.body.id),
    ).toBeUndefined();
  });

  it('las rutas de entrenamiento ya no existen', async () => {
    await http().post('/ml/train/classifier').set(auth).expect(404);
  });
});
