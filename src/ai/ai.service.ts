import { Injectable, Logger } from '@nestjs/common';
import { AccountsService } from 'src/accounts/accounts.service';
import { LedgerService } from 'src/ledger/ledger.service';
import { Decimal } from 'src/ledger/money';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReconciliationService } from 'src/reconciliation/reconciliation.service';
import { APP_TZ, ReportsService } from 'src/reports/reports.service';
import { FinancialTools, TOOL_DEFINITIONS, toolLabel } from './financial-tools';
import {
  AiProviderError,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  LlmProvider,
} from './llm.provider';
import {
  PROMPT_VERSIONS,
  RECEIPT_PROMPT,
  classifyPrompt,
  copilotSystemPrompt,
  insightsPrompt,
} from './prompts';

export type ChatEvent =
  | { type: 'step'; tool: string; label: string }
  | { type: 'message'; text: string; tools: string[] }
  | { type: 'error'; message: string; kind: string };

export interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

const MAX_TOOL_ROUNDS = 5;
const MAX_HISTORY = 12;
const INSIGHTS_TTL_MS = 6 * 60 * 60 * 1000;

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly insightsCache = new Map<
    string,
    { key: string; at: number; value: unknown }
  >();

  constructor(
    private readonly llm: LlmProvider,
    private readonly tools: FinancialTools,
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
    private readonly accounts: AccountsService,
    private readonly reconciliation: ReconciliationService,
    private readonly ledger: LedgerService,
  ) {}

  /** Categorías de gasto del usuario (crea las por defecto si todavía no existen). */
  private async expenseCategories(userId: string) {
    await this.ledger.transaction((tx) =>
      this.ledger.ensureUserSetup(tx, userId),
    );
    return this.prisma.category.findMany({
      where: { userId, kind: 'EXPENSE', archivedAt: null, slug: { not: null } },
      select: { id: true, slug: true, name: true },
    });
  }

  status() {
    const c = this.llm.config;
    return {
      enabled: c.enabled,
      provider: c.provider,
      model: c.model,
      visionModel: c.visionModel,
    };
  }

  // ─── Observabilidad ──────────────────────────────────────────────────────

  /** Envuelve una llamada al modelo y registra métricas (sin contenido). */
  private async call(
    req: ChatRequest,
    acc: { tokensIn: number; tokensOut: number },
  ): Promise<ChatResponse> {
    const res = await this.llm.chat(req);
    acc.tokensIn += res.usage.inputTokens;
    acc.tokensOut += res.usage.outputTokens;
    return res;
  }

  private async record(
    userId: string,
    feature: keyof typeof PROMPT_VERSIONS,
    started: number,
    acc: { tokensIn: number; tokensOut: number },
    extra: {
      status: 'ok' | 'error';
      errorKind?: string;
      toolCalls?: string[];
      rounds?: number;
      model?: string;
    },
  ) {
    const c = this.llm.config;
    const cost =
      (acc.tokensIn * c.costInputPerMTok +
        acc.tokensOut * c.costOutputPerMTok) /
      1_000_000;
    try {
      await this.prisma.aiInteraction.create({
        data: {
          userId,
          feature,
          promptVersion: PROMPT_VERSIONS[feature],
          provider: c.provider,
          model: extra.model ?? c.model,
          status: extra.status,
          errorKind: extra.errorKind,
          latencyMs: Date.now() - started,
          inputTokens: acc.tokensIn,
          outputTokens: acc.tokensOut,
          toolCalls: extra.toolCalls ?? [],
          rounds: extra.rounds ?? 1,
          costUsd: new Decimal(cost.toFixed(6)),
        },
      });
    } catch (e) {
      this.logger.warn(
        `No se pudo registrar la interacción: ${(e as Error).message}`,
      );
    }
  }

  /** Métricas agregadas de uso (por usuario) para la pantalla de transparencia. */
  async usage(userId: string) {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const rows = await this.prisma.aiInteraction.groupBy({
      by: ['feature', 'status'],
      where: { userId, createdAt: { gte: since } },
      _count: { _all: true },
      _avg: { latencyMs: true },
      _sum: { inputTokens: true, outputTokens: true, costUsd: true },
    });
    return rows.map((r) => ({
      feature: r.feature,
      status: r.status,
      calls: r._count._all,
      avgLatencyMs: Math.round(r._avg.latencyMs ?? 0),
      inputTokens: r._sum.inputTokens ?? 0,
      outputTokens: r._sum.outputTokens ?? 0,
      costUsd: (r._sum.costUsd ?? new Decimal(0)).toFixed(4),
    }));
  }

  // ─── Copiloto conversacional con herramientas ────────────────────────────

  async chat(
    user: { id: string; name: string },
    history: HistoryMessage[],
    message: string,
    emit: (e: ChatEvent) => void,
  ): Promise<void> {
    const started = Date.now();
    const acc = { tokensIn: 0, tokensOut: 0 };
    const used: string[] = [];
    let rounds = 0;
    const today = new Intl.DateTimeFormat('es-AR', {
      timeZone: APP_TZ,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(new Date());

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: copilotSystemPrompt({
          today,
          userName: user.name.split(' ')[0],
          timezone: APP_TZ,
        }),
      },
      ...history.slice(-MAX_HISTORY).map(
        (m) =>
          ({
            role: m.role,
            content: m.content.slice(0, 4000),
          }) as ChatMessage,
      ),
      { role: 'user', content: message },
    ];

    try {
      for (; rounds < MAX_TOOL_ROUNDS; rounds++) {
        const res = await this.call(
          { messages, tools: TOOL_DEFINITIONS, temperature: 0.2 },
          acc,
        );
        if (res.toolCalls.length === 0) {
          emit({
            type: 'message',
            text:
              (res.content ?? '').trim() || 'No tengo una respuesta para eso.',
            tools: [...new Set(used)],
          });
          await this.record(user.id, 'copilot', started, acc, {
            status: 'ok',
            toolCalls: used,
            rounds: rounds + 1,
            model: res.model,
          });
          return;
        }
        messages.push({
          role: 'assistant',
          content: res.content ?? null,
          tool_calls: res.toolCalls,
        });
        for (const call of res.toolCalls) {
          used.push(call.function.name);
          emit({
            type: 'step',
            tool: call.function.name,
            label: toolLabel(call.function.name),
          });
          const result = await this.tools.run(
            user.id,
            call.function.name,
            call.function.arguments,
          );
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: result,
          });
        }
      }
      // Demasiadas rondas: pedir una respuesta final sin más herramientas.
      const final = await this.call({ messages, temperature: 0.2 }, acc);
      emit({
        type: 'message',
        text: (final.content ?? '').trim(),
        tools: [...new Set(used)],
      });
      await this.record(user.id, 'copilot', started, acc, {
        status: 'ok',
        toolCalls: used,
        rounds: rounds + 1,
      });
    } catch (e) {
      const err =
        e instanceof AiProviderError
          ? e
          : new AiProviderError((e as Error).message, 'upstream');
      this.logger.warn(`chat falló: ${err.kind}`);
      emit({ type: 'error', kind: err.kind, message: friendlyError(err) });
      await this.record(user.id, 'copilot', started, acc, {
        status: 'error',
        errorKind: err.kind,
        toolCalls: used,
        rounds,
      });
    }
  }

  // ─── Clasificación de gastos (híbrida: historial primero, modelo después) ──

  async classify(userId: string, description: string, amount?: string) {
    const desc = description.trim().slice(0, 140);
    const categories = await this.expenseCategories(userId);
    const bySlug = new Map(categories.map((c) => [c.slug!, c]));

    // 1) Historial exacto: si el usuario ya clasificó esta misma descripción, se respeta.
    const examples = await this.similarExamples(userId, desc);
    const exact = examples.filter((e) => e.normalized === normalize(desc));
    if (
      exact.length >= 2 &&
      new Set(exact.map((e) => e.slug)).size === 1 &&
      bySlug.has(exact[0].slug)
    ) {
      const c = bySlug.get(exact[0].slug)!;
      return {
        categoryId: c.id,
        categorySlug: c.slug,
        categoryName: c.name,
        confidence: 0.95,
        source: 'history' as const,
        reason: `Ya clasificaste "${exact[0].description}" así ${exact.length} veces.`,
      };
    }

    // 2) Modelo con salida estructurada, condicionado por los ejemplos del usuario.
    const started = Date.now();
    const acc = { tokensIn: 0, tokensOut: 0 };
    const slugs = categories.map((c) => c.slug!);
    try {
      const res = await this.structured(acc, {
        messages: [
          {
            role: 'user',
            content: classifyPrompt({
              description: desc,
              amount,
              categories: categories.map((c) => ({
                slug: c.slug!,
                name: c.name,
              })),
              examples: examples
                .slice(0, 12)
                .map((e) => ({ description: e.description, category: e.slug })),
            }),
          },
        ],
        temperature: 0,
        jsonSchema: {
          name: 'classification',
          schema: {
            type: 'object',
            properties: {
              categorySlug: { type: 'string', enum: slugs },
              confidence: { type: 'number' },
              reason: { type: 'string' },
            },
            required: ['categorySlug', 'confidence', 'reason'],
            additionalProperties: false,
          },
        },
      });
      const out = res as {
        categorySlug?: string;
        confidence?: number;
        reason?: string;
      };
      const c = out.categorySlug ? bySlug.get(out.categorySlug) : undefined;
      await this.record(userId, 'classify', started, acc, { status: 'ok' });
      if (!c)
        return {
          categoryId: null,
          categorySlug: null,
          categoryName: null,
          confidence: 0,
          source: 'model' as const,
          reason: 'El modelo devolvió una categoría que no existe.',
        };
      return {
        categoryId: c.id,
        categorySlug: c.slug,
        categoryName: c.name,
        confidence: clamp01(out.confidence),
        source: 'model' as const,
        reason: String(out.reason ?? '').slice(0, 200),
      };
    } catch (e) {
      const kind = e instanceof AiProviderError ? e.kind : 'bad_response';
      await this.record(userId, 'classify', started, acc, {
        status: 'error',
        errorKind: kind,
      });
      throw e;
    }
  }

  /** Gastos pasados del usuario con palabras en común, y la categoría que les asignó. */
  private async similarExamples(userId: string, desc: string) {
    const words = normalize(desc)
      .split(' ')
      .filter((w) => w.length >= 3)
      .slice(0, 5);
    if (words.length === 0) return [];
    const rows = await this.prisma.$queryRaw<
      { description: string; slug: string }[]
    >`
      SELECT e.description, c.slug
      FROM "JournalEntry" e
      JOIN "Posting" p ON p."entryId" = e.id
      JOIN "Category" c ON c.id = p."categoryId"
      WHERE e."userId" = ${userId} AND e.type = 'EXPENSE' AND e."voidedAt" IS NULL
        AND e."needsReview" = false AND c.kind = 'EXPENSE' AND c.slug IS NOT NULL
        AND lower(e.description) ~ ${words.map(escapeRegex).join('|')}
      ORDER BY e.date DESC LIMIT 40`;
    return rows.map((r) => ({ ...r, normalized: normalize(r.description) }));
  }

  // ─── Lectura de tickets (modelo multimodal) ──────────────────────────────

  async receipt(userId: string, image: Buffer, mime: string) {
    const categories = await this.expenseCategories(userId);
    const bySlug = new Map(categories.map((c) => [c.slug!, c]));
    const started = Date.now();
    const acc = { tokensIn: 0, tokensOut: 0 };
    const nullable = (type: string) => ({ type: [type, 'null'] });
    try {
      const raw = (await this.structured(acc, {
        model: this.llm.config.visionModel,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `${RECEIPT_PROMPT}\n\nCategorías permitidas: ${categories.map((c) => `${c.slug} (${c.name})`).join(', ')}`,
              },
              {
                type: 'image_url',
                image_url: {
                  url: `data:${mime};base64,${image.toString('base64')}`,
                },
              },
            ],
          },
        ],
        jsonSchema: {
          name: 'receipt',
          schema: {
            type: 'object',
            properties: {
              merchant: nullable('string'),
              date: nullable('string'),
              total: nullable('string'),
              currency: nullable('string'),
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    description: { type: 'string' },
                    quantity: nullable('number'),
                    amount: nullable('string'),
                    categorySlug: nullable('string'),
                    confidence: { type: 'number' },
                  },
                  required: [
                    'description',
                    'quantity',
                    'amount',
                    'categorySlug',
                    'confidence',
                  ],
                  additionalProperties: false,
                },
              },
              warnings: { type: 'array', items: { type: 'string' } },
            },
            required: [
              'merchant',
              'date',
              'total',
              'currency',
              'items',
              'warnings',
            ],
            additionalProperties: false,
          },
        },
      })) as ReceiptRaw;
      await this.record(userId, 'receipt', started, acc, {
        status: 'ok',
        model: this.llm.config.visionModel,
      });
      return validateReceipt(raw, bySlug);
    } catch (e) {
      const kind = e instanceof AiProviderError ? e.kind : 'bad_response';
      await this.record(userId, 'receipt', started, acc, {
        status: 'error',
        errorKind: kind,
      });
      throw e;
    }
  }

  // ─── Recomendaciones basadas en evidencia ────────────────────────────────

  async insights(userId: string, force = false) {
    const fingerprint = await this.dataFingerprint(userId);
    const cached = this.insightsCache.get(userId);
    if (
      !force &&
      cached &&
      cached.key === fingerprint &&
      Date.now() - cached.at < INSIGHTS_TTL_MS
    ) {
      return { ...(cached.value as object), cached: true };
    }

    const month = this.reports.currentMonth();
    const to = new Date();
    const [summary, cashFlow, recurring, accountsSummary, unexplained] =
      await Promise.all([
        this.reports.monthSummary(userId, month),
        this.reports.cashFlow(userId, 6),
        this.reports.recurring(userId),
        this.accounts.summary(userId),
        this.reconciliation.unexplainedReport(
          userId,
          new Date(to.getTime() - 90 * 86_400_000).toISOString(),
          to.toISOString(),
        ),
      ]);
    const monthsWithData = cashFlow.filter(
      (m) => m.income !== '0.00' || m.expenses !== '0.00',
    ).length;
    const facts = {
      currentMonth: summary,
      last6Months: cashFlow,
      monthsWithData,
      recurring: recurring.slice(0, 8),
      accounts: accountsSummary,
      reconciliationDifferencesLast90Days: unexplained,
    };

    const started = Date.now();
    const acc = { tokensIn: 0, tokensOut: 0 };
    try {
      const raw = (await this.structured(acc, {
        temperature: 0.3,
        messages: [
          {
            role: 'user',
            content: insightsPrompt(facts, to.toISOString().slice(0, 10)),
          },
        ],
        jsonSchema: {
          name: 'insights',
          schema: {
            type: 'object',
            properties: {
              insights: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    body: { type: 'string' },
                    evidence: { type: 'string' },
                    period: { type: 'string' },
                    action: { type: 'string' },
                    confidence: {
                      type: 'string',
                      enum: ['alta', 'media', 'baja'],
                    },
                    kind: {
                      type: 'string',
                      enum: [
                        'ahorro',
                        'gasto',
                        'recurrente',
                        'conciliacion',
                        'datos',
                      ],
                    },
                  },
                  required: [
                    'title',
                    'body',
                    'evidence',
                    'period',
                    'action',
                    'confidence',
                    'kind',
                  ],
                  additionalProperties: false,
                },
              },
            },
            required: ['insights'],
            additionalProperties: false,
          },
        },
      })) as { insights?: Record<string, string>[] };
      await this.record(userId, 'insights', started, acc, { status: 'ok' });
      const value = {
        generatedAt: new Date().toISOString(),
        monthsWithData,
        insights: (raw.insights ?? []).slice(0, 4).map((i) => ({
          title: String(i.title ?? '').slice(0, 120),
          body: String(i.body ?? '').slice(0, 400),
          evidence: String(i.evidence ?? '').slice(0, 300),
          period: String(i.period ?? '').slice(0, 60),
          action: String(i.action ?? '').slice(0, 200),
          confidence: ['alta', 'media', 'baja'].includes(i.confidence)
            ? i.confidence
            : 'baja',
          kind: i.kind ?? 'datos',
        })),
      };
      this.insightsCache.set(userId, {
        key: fingerprint,
        at: Date.now(),
        value,
      });
      return { ...value, cached: false };
    } catch (e) {
      const kind = e instanceof AiProviderError ? e.kind : 'bad_response';
      await this.record(userId, 'insights', started, acc, {
        status: 'error',
        errorKind: kind,
      });
      throw e;
    }
  }

  private async dataFingerprint(userId: string) {
    const agg = await this.prisma.journalEntry.aggregate({
      where: { userId },
      _count: { _all: true },
      _max: { createdAt: true },
    });
    return `${agg._count._all}:${agg._max.createdAt?.toISOString() ?? '-'}`;
  }

  /**
   * Llamada con salida estructurada. Si el proveedor no acepta el JSON Schema
   * (400), reintenta pidiendo JSON por instrucción. Siempre parsea y valida acá.
   */
  private async structured(
    acc: { tokensIn: number; tokensOut: number },
    req: ChatRequest,
  ): Promise<unknown> {
    let res: ChatResponse;
    try {
      res = await this.call(req, acc);
    } catch (e) {
      if (
        !(
          e instanceof AiProviderError &&
          e.kind === 'bad_response' &&
          e.status === 400
        ) ||
        !req.jsonSchema
      )
        throw e;
      const schemaHint = `\n\nRespondé SOLO con un objeto JSON válido que cumpla este JSON Schema, sin texto adicional:\n${JSON.stringify(req.jsonSchema.schema)}`;
      const messages = req.messages.map((m, i) =>
        i === req.messages.length - 1 && m.role === 'user'
          ? typeof m.content === 'string'
            ? { ...m, content: m.content + schemaHint }
            : {
                ...m,
                content: [
                  ...m.content,
                  { type: 'text' as const, text: schemaHint },
                ],
              }
          : m,
      );
      res = await this.call({ ...req, messages, jsonSchema: undefined }, acc);
    }
    return parseJson(res.content);
  }
}

// ─── Utilidades ────────────────────────────────────────────────────────────

interface ReceiptRaw {
  merchant: string | null;
  date: string | null;
  total: string | null;
  currency: string | null;
  items: {
    description: string;
    quantity: number | null;
    amount: string | null;
    categorySlug: string | null;
    confidence: number;
  }[];
  warnings: string[];
}

const LOW_CONFIDENCE = 0.6;
const AMOUNT_RE = /^-?\d{1,12}(\.\d{1,2})?$/;

/** Valida lo extraído: importes parseables, categorías existentes, suma vs total. */
export function validateReceipt(
  raw: ReceiptRaw,
  bySlug: Map<string, { id: string; slug: string | null; name: string }>,
) {
  const warnings = [
    ...(Array.isArray(raw.warnings) ? raw.warnings.map(String) : []),
  ];
  const cleanAmount = (v: unknown) => {
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    const s = String(v).replace(/\s|\$/g, '');
    return AMOUNT_RE.test(s) ? new Decimal(s).toFixed(2) : null;
  };
  const items = (Array.isArray(raw.items) ? raw.items : [])
    .slice(0, 60)
    .map((it) => {
      const amount = cleanAmount(it.amount);
      const cat = it.categorySlug ? bySlug.get(it.categorySlug) : undefined;
      const confidence = clamp01(it.confidence);
      return {
        description: String(it.description ?? '').slice(0, 140),
        quantity: typeof it.quantity === 'number' ? it.quantity : null,
        amount,
        categoryId: cat?.id ?? null,
        categorySlug: cat?.slug ?? null,
        categoryName: cat?.name ?? null,
        confidence,
        lowConfidence: amount === null || confidence < LOW_CONFIDENCE,
      };
    });
  const total = cleanAmount(raw.total);
  const itemsSum = items.reduce(
    (s, i) => (i.amount ? s.plus(i.amount) : s),
    new Decimal(0),
  );
  const unreadable = items.filter((i) => i.amount === null).length;
  let totalsMatch: boolean | null = null;
  if (total) {
    totalsMatch = itemsSum.eq(total);
    if (!totalsMatch) {
      warnings.push(
        `La suma de los ítems ($${itemsSum.toFixed(2)}) no coincide con el total del ticket ($${total}). Revisá antes de guardar.`,
      );
    }
  } else {
    warnings.push('No se pudo leer el total del ticket.');
  }
  if (unreadable) warnings.push(`${unreadable} ítem(s) sin importe legible.`);
  const date =
    typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)
      ? raw.date
      : null;
  return {
    merchant: raw.merchant ? String(raw.merchant).slice(0, 80) : null,
    date,
    total,
    currency: raw.currency ?? 'ARS',
    items,
    itemsSum: itemsSum.toFixed(2),
    totalsMatch,
    warnings,
  };
}

export function parseJson(content: string | null): unknown {
  if (!content)
    throw new AiProviderError('Respuesta vacía del modelo', 'bad_response');
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        /* cae al error */
      }
    }
    throw new AiProviderError(
      'El modelo no devolvió JSON válido',
      'bad_response',
    );
  }
}

function friendlyError(e: AiProviderError) {
  switch (e.kind) {
    case 'not_configured':
      return 'La IA no está configurada en el servidor (falta la clave del proveedor).';
    case 'rate_limited':
      return 'El proveedor de IA está limitando las consultas. Probá de nuevo en un minuto.';
    case 'auth':
      return 'La clave del proveedor de IA es inválida o no tiene permisos.';
    case 'timeout':
      return 'El modelo tardó demasiado en responder. Probá de nuevo.';
    default:
      return 'No se pudo obtener respuesta del modelo. Probá de nuevo.';
  }
}

const clamp01 = (n: unknown) => Math.min(1, Math.max(0, Number(n) || 0));
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
