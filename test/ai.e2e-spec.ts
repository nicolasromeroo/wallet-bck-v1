/**
 * Módulo de IA con un proveedor FALSO y guionado: verifica el bucle de herramientas,
 * el aislamiento de datos entre usuarios, el streaming SSE, la observabilidad y la
 * validación de salidas. No llama a ningún servicio externo.
 * (La evaluación contra el modelo real está en `npm run ai:eval`.)
 */
import { PROMPT_VERSIONS } from 'src/ai/prompts';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { loadAiConfig } from 'src/ai/ai.config';
import {
  AiProviderError,
  ChatRequest,
  ChatResponse,
  LlmProvider,
} from 'src/ai/llm.provider';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { PrismaService } from 'src/prisma/prisma.service';

class ScriptedProvider extends LlmProvider {
  readonly config = {
    ...loadAiConfig({
      AI_PROVIDER: 'custom',
      AI_BASE_URL: 'http://fake',
      AI_MODEL: 'fake-model',
      AI_API_KEY: 'x',
    }),
  };
  requests: ChatRequest[] = [];
  script: ((req: ChatRequest) => Partial<ChatResponse>)[] = [];

  chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(JSON.parse(JSON.stringify(req)) as ChatRequest);
    const step = this.script.shift();
    if (!step) throw new Error('script agotado');
    return Promise.resolve({
      content: null,
      toolCalls: [],
      usage: { inputTokens: 100, outputTokens: 20 },
      model: 'fake-model',
      ...step(req),
    });
  }
}

let app: INestApplication;
let prisma: PrismaService;
const llm = new ScriptedProvider();

async function user() {
  const email = `ai-${randomUUID()}@test.dev`;
  const http = () => request(app.getHttpServer());
  const reg = await http()
    .post('/auth/register')
    .send({ email, password: 'secreto123', name: 'Ana Test' })
    .expect(201);
  const login = await http()
    .post('/auth/login')
    .send({ email, password: 'secreto123' })
    .expect(201);
  const h = { Authorization: `Bearer ${login.body.accessToken as string}` };
  return {
    id: reg.body.id as string,
    get: (u: string) => http().get(u).set(h),
    post: (u: string, b: object = {}) => http().post(u).set(h).send(b),
    raw: () => http(),
    h,
  };
}

/** Parsea un cuerpo text/event-stream en eventos. */
function sse(text: string) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const data = block.split('\n').find((l) => l.startsWith('data: '));
      return data
        ? (JSON.parse(data.slice(6)) as { type: string; [k: string]: unknown })
        : null;
    })
    .filter((e): e is { type: string; [k: string]: unknown } => !!e);
}

beforeAll(async () => {
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(LlmProvider)
    .useValue(llm)
    .compile();
  app = mod.createNestApplication();
  configureApp(app);
  await app.listen(0);
  prisma = app.get(PrismaService);
});
afterAll(() => app.close());
beforeEach(() => {
  llm.requests = [];
  llm.script = [];
});

describe('Copiloto con herramientas', () => {
  it('ejecuta la herramienta pedida con los datos DEL USUARIO del token y transmite pasos', async () => {
    const ana = await user();
    const otro = await user();
    await ana
      .post('/accounts', {
        name: 'Efectivo Ana',
        type: 'CASH',
        openingBalance: '150000',
      })
      .expect(201);
    await otro
      .post('/accounts', {
        name: 'Cuenta Ajena',
        type: 'BANK',
        openingBalance: '999999',
      })
      .expect(201);

    llm.script = [
      () => ({
        toolCalls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'get_accounts', arguments: '{}' },
          },
        ],
      }),
      (req) => {
        const toolMsg = req.messages.find((m) => m.role === 'tool');
        return {
          content: `Tenés **$ 150.000** (dato: ${toolMsg && 'content' in toolMsg ? toolMsg.content.length : 0} chars)`,
        };
      },
    ];

    const res = await ana
      .raw()
      .post('/ai/chat')
      .set(ana.h)
      .send({ message: '¿Cuánto tengo?' })
      .expect(201);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const events = sse(res.text);
    expect(events.map((e) => e.type)).toEqual(['step', 'message', 'done']);
    expect(events[0]).toMatchObject({
      tool: 'get_accounts',
      label: 'Consultando saldos de tus cuentas',
    });
    expect(events[1]).toMatchObject({ tools: ['get_accounts'] });

    // El resultado de la herramienta que vio el modelo es el de Ana, nunca el de otro usuario.
    const toolResult = llm.requests[1].messages.find((m) => m.role === 'tool');
    const content =
      toolResult && 'content' in toolResult ? String(toolResult.content) : '';
    expect(content).toContain('Efectivo Ana');
    expect(content).toContain('150000.00');
    expect(content).not.toContain('Cuenta Ajena');
    expect(content).not.toContain('999999');

    // Se envían definiciones de herramientas y el prompt de sistema con las reglas.
    expect(llm.requests[0].tools?.map((t) => t.function.name)).toContain(
      'search_transactions',
    );
    const system = llm.requests[0].messages[0];
    expect(system.role).toBe('system');
    expect(JSON.stringify('content' in system ? system.content : '')).toMatch(
      /nunca inventes/i,
    );

    // Observabilidad: métricas sin contenido.
    const log = await prisma.aiInteraction.findFirstOrThrow({
      where: { userId: ana.id, feature: 'copilot' },
    });
    expect(log).toMatchObject({
      status: 'ok',
      inputTokens: 200,
      outputTokens: 40,
      rounds: 2,
      promptVersion: PROMPT_VERSIONS.copilot,
    });
    expect(log.toolCalls).toEqual(['get_accounts']);
  });

  it('una herramienta inexistente o con argumentos inválidos no rompe: el modelo recibe el error', async () => {
    const ana = await user();
    llm.script = [
      () => ({
        toolCalls: [
          {
            id: 'a',
            type: 'function',
            function: { name: 'drop_tables', arguments: '{}' },
          },
          {
            id: 'b',
            type: 'function',
            function: { name: 'search_transactions', arguments: '{no json' },
          },
        ],
      }),
      () => ({ content: 'ok' }),
    ];
    const res = await ana
      .raw()
      .post('/ai/chat')
      .set(ana.h)
      .send({ message: 'x' })
      .expect(201);
    expect(sse(res.text).find((e) => e.type === 'message')).toMatchObject({
      text: 'ok',
    });
    const tools = llm.requests[1].messages
      .filter((m) => m.role === 'tool')
      .map((m) => ('content' in m ? String(m.content) : ''));
    expect(tools[0]).toContain('Herramienta desconocida');
    expect(tools[1]).toContain('Argumentos inválidos');
  });

  it('si el proveedor falla, se emite un error legible y queda registrado', async () => {
    const ana = await user();
    llm.script = []; // el proveedor lanza
    const res = await ana
      .raw()
      .post('/ai/chat')
      .set(ana.h)
      .send({ message: 'hola' })
      .expect(201);
    const ev = sse(res.text);
    expect(ev[0].type).toBe('error');
    const log = await prisma.aiInteraction.findFirstOrThrow({
      where: { userId: ana.id },
    });
    expect(log.status).toBe('error');
  });

  it('search_transactions filtra por texto y suma exacto', async () => {
    const ana = await user();
    const acc = await ana
      .post('/accounts', {
        name: 'Efectivo',
        type: 'CASH',
        openingBalance: '1000',
      })
      .expect(201);
    for (const [d, t] of [
      ['Netflix', '7.99'],
      ['Netflix', '8.01'],
      ['Kiosco', '100'],
    ])
      await ana
        .post('/transactions/expenses', {
          accountId: acc.body.id,
          total: t,
          description: d,
        })
        .expect(201);
    llm.script = [
      () => ({
        toolCalls: [
          {
            id: 's',
            type: 'function',
            function: {
              name: 'search_transactions',
              arguments: JSON.stringify({ text: 'netflix' }),
            },
          },
        ],
      }),
      () => ({ content: 'listo' }),
    ];
    await ana
      .raw()
      .post('/ai/chat')
      .set(ana.h)
      .send({ message: 'netflix?' })
      .expect(201);
    const tool = llm.requests[1].messages.find((m) => m.role === 'tool');
    const data = JSON.parse(
      tool && 'content' in tool ? String(tool.content) : '{}',
    ) as { matches: number; totalAmount: string };
    expect(data).toMatchObject({ matches: 2, totalAmount: '16.00' });
  });
});

describe('Clasificación híbrida', () => {
  it('usa el historial del usuario sin llamar al modelo cuando ya clasificó esa descripción', async () => {
    const ana = await user();
    const acc = await ana
      .post('/accounts', {
        name: 'Efectivo',
        type: 'CASH',
        openingBalance: '1000',
      })
      .expect(201);
    const cats = (await ana.get('/categories?kind=EXPENSE')).body as {
      id: string;
      slug: string;
    }[];
    const sus = cats.find((c) => c.slug === 'SUSCRIPCIONES')!.id;
    for (let i = 0; i < 2; i++)
      await ana
        .post('/transactions/expenses', {
          accountId: acc.body.id,
          total: '10',
          description: 'Spotify Premium',
          lines: [{ categoryId: sus, amount: '10' }],
        })
        .expect(201);
    const r = await ana
      .post('/ai/classify', { description: 'spotify premium' })
      .expect(201);
    expect(r.body).toMatchObject({
      categorySlug: 'SUSCRIPCIONES',
      source: 'history',
    });
    expect(llm.requests).toHaveLength(0);
  });

  it('con el modelo: incluye ejemplos del usuario y descarta categorías inexistentes', async () => {
    const ana = await user();
    llm.script = [
      () => ({
        content: JSON.stringify({
          categorySlug: 'INVENTADA',
          confidence: 0.9,
          reason: 'x',
        }),
      }),
    ];
    const bad = await ana
      .post('/ai/classify', { description: 'algo raro' })
      .expect(201);
    expect(bad.body).toMatchObject({ categoryId: null, confidence: 0 });

    llm.script = [
      () => ({
        content:
          '```json\n{"categorySlug":"COMIDA","confidence":1.7,"reason":"restaurante"}\n```',
      }),
    ];
    const ok = await ana
      .post('/ai/classify', { description: 'Parrilla Don Juan' })
      .expect(201);
    expect(ok.body).toMatchObject({
      categorySlug: 'COMIDA',
      confidence: 1,
      source: 'model',
    });
    const schema = llm.requests.at(-1)!.jsonSchema!.schema as {
      properties: { categorySlug: { enum: string[] } };
    };
    expect(schema.properties.categorySlug.enum).toContain('COMIDA');
  });
});

describe('Lectura de tickets', () => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  it('valida importes, marca baja confianza, detecta que la suma no da el total y no inventa', async () => {
    const ana = await user();
    llm.script = [
      () => ({
        content: JSON.stringify({
          merchant: 'Almacén Don José',
          date: '2026-11-08',
          total: '25000.00',
          currency: 'ARS',
          items: [
            {
              description: 'Yerba',
              quantity: 1,
              amount: '12000',
              categorySlug: 'ALMACEN',
              confidence: 0.95,
            },
            {
              description: 'Lavandina',
              quantity: 1,
              amount: '5000',
              categorySlug: 'LIMPIEZA',
              confidence: 0.9,
            },
            {
              description: '???',
              quantity: null,
              amount: null,
              categorySlug: null,
              confidence: 0.2,
            },
            {
              description: 'Queso',
              quantity: 1,
              amount: '7.000,00',
              categorySlug: 'NO_EXISTE',
              confidence: 0.4,
            },
          ],
          warnings: [],
        }),
      }),
    ];
    const r = await ana
      .raw()
      .post('/ai/receipt')
      .set(ana.h)
      .attach('file', PNG, 'ticket.png')
      .expect(201);
    expect(r.body).toMatchObject({
      merchant: 'Almacén Don José',
      date: '2026-11-08',
      total: '25000.00',
      itemsSum: '17000.00',
      totalsMatch: false,
    });
    expect(r.body.items[0]).toMatchObject({
      amount: '12000.00',
      categorySlug: 'ALMACEN',
      lowConfidence: false,
    });
    expect(r.body.items[2]).toMatchObject({
      amount: null,
      lowConfidence: true,
    });
    // "7.000,00" no es un importe válido en formato API: se descarta, no se adivina.
    expect(r.body.items[3]).toMatchObject({
      amount: null,
      categorySlug: null,
      lowConfidence: true,
    });
    expect((r.body.warnings as string[]).join(' ')).toMatch(/no coincide/);
    // La imagen viajó al modelo como data URL y no se persistió nada.
    const content = llm.requests[0].messages[0].content as {
      type: string;
      image_url?: { url: string };
    }[];
    expect(content.find((c) => c.type === 'image_url')?.image_url?.url).toMatch(
      /^data:image\/png;base64,/,
    );
    expect(await prisma.journalEntry.count({ where: { userId: ana.id } })).toBe(
      0,
    );
  });

  it('rechaza archivos que no son imágenes aunque digan serlo', async () => {
    const ana = await user();
    await ana
      .raw()
      .post('/ai/receipt')
      .set(ana.h)
      .attach('file', Buffer.from('<?php echo 1; ?>'), {
        filename: 'x.png',
        contentType: 'image/png',
      })
      .expect(400);
  });
});

describe('Recomendaciones', () => {
  it('envía hechos calculados al modelo y cachea mientras los datos no cambian', async () => {
    const ana = await user();
    await ana
      .post('/accounts', {
        name: 'Efectivo',
        type: 'CASH',
        openingBalance: '1000',
      })
      .expect(201);
    const insight = {
      title: 'Pocos datos',
      body: 'b',
      evidence: 'e',
      period: 'nov',
      action: 'a',
      confidence: 'baja',
      kind: 'datos',
    };
    llm.script = [() => ({ content: JSON.stringify({ insights: [insight] }) })];
    const r1 = await ana.get('/ai/insights').expect(200);
    expect(r1.body).toMatchObject({ cached: false, insights: [insight] });
    const first = llm.requests[0].messages[0];
    const prompt =
      'content' in first && typeof first.content === 'string'
        ? first.content
        : '';
    expect(prompt).toContain('"last6Months"');
    const r2 = await ana.get('/ai/insights').expect(200);
    expect(r2.body.cached).toBe(true);
    expect(llm.requests).toHaveLength(1);
  });

  it('sin IA configurada responde 503 explicativo (no inventa)', async () => {
    const ana = await user();
    const cfg = llm.config;
    (llm as { config: unknown }).config = { ...cfg, enabled: false };
    const orig = llm.chat.bind(llm);
    llm.chat = () =>
      Promise.reject(new AiProviderError('no', 'not_configured'));
    await ana.get('/ai/insights?refresh=true').expect(503);
    llm.chat = orig;
    (llm as { config: unknown }).config = cfg;
  });
});
