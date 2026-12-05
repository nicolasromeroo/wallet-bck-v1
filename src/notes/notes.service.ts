import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Note, NoteEntity, NoteKind, Prisma } from '@prisma/client';
import { AnalysisService } from 'src/analysis/analysis.service';
import { addMonths } from 'src/analysis/analysis.math';
import { Decimal, money, toApi } from 'src/ledger/money';
import { PrismaService } from 'src/prisma/prisma.service';
import { APP_TZ, ReportsService } from 'src/reports/reports.service';
import { CreateNoteDto } from './dto/create-note.dto';
import { UpdateNoteDto } from './dto/update-note.dto';

const MESES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];
const monthLabel = (m: string) =>
  `${MESES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const localMonth = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TZ,
    year: 'numeric',
    month: '2-digit',
  })
    .format(d)
    .slice(0, 7);

/** Cumplida si el ahorro real llega al 80 % de lo esperado. */
const DECISION_OK = 0.8;

export type TimelineItem =
  | { type: 'note'; date: string; note: ReturnType<NotesService['present']> }
  | {
      type: 'event';
      date: string;
      event: {
        kind:
          | 'PLAN_CREATED'
          | 'PLAN_FINISHES'
          | 'RECONCILIATION'
          | 'INCOME_CHANGE'
          | 'MONTH_CLOSE_MISSING';
        title: string;
        body: string;
        tone: 'info' | 'pos' | 'warn' | 'neg';
        link?: { entityType: NoteEntity; entityId: string };
        amount?: string;
      };
    };

/**
 * Bitácora: el porqué detrás de los números. Notas vinculadas a cualquier entidad,
 * decisiones que se verifican solas contra el ledger, cierres de mes con los
 * números congelados y una línea de tiempo que mezcla notas y hechos automáticos.
 */
@Injectable()
export class NotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
    private readonly analysis: AnalysisService,
  ) {}

  // ─── Validación ──────────────────────────────────────────────────────────

  /** El vínculo debe existir y ser del usuario (404 idéntico para "no existe" y "es de otro"). */
  private async checkEntity(
    userId: string,
    type: NoteEntity | null | undefined,
    id: string | null | undefined,
  ) {
    if (!type && !id) return;
    if (!type || !id)
      throw new BadRequestException('El vínculo necesita tipo e id.');
    const found =
      type === 'MONTH'
        ? MONTH_RE.test(id)
        : type === 'ENTRY'
          ? await this.prisma.journalEntry.count({ where: { id, userId } })
          : type === 'ACCOUNT'
            ? await this.prisma.financialAccount.count({
                where: { id, userId },
              })
            : type === 'CATEGORY'
              ? await this.prisma.category.count({ where: { id, userId } })
              : await this.prisma.installmentPlan.count({
                  where: { id, userId },
                });
    if (!found)
      throw new NotFoundException('No encontramos lo que querés vincular.');
  }

  private async data(
    userId: string,
    dto: CreateNoteDto | UpdateNoteDto,
    current?: Note,
  ) {
    const kind = dto.kind ?? current?.kind ?? 'REFLEXION';
    const entityType =
      dto.entityType !== undefined ? dto.entityType : current?.entityType;
    const entityId =
      dto.entityId !== undefined ? dto.entityId : current?.entityId;
    if (dto.entityType !== undefined || dto.entityId !== undefined)
      await this.checkEntity(userId, entityType, entityId);

    const exclude = dto.excludeFromStats ?? current?.excludeFromStats ?? false;
    if (exclude && !(kind === 'CONTEXTO' && entityType === 'ENTRY'))
      throw new BadRequestException(
        'Solo una nota de contexto vinculada a un movimiento puede sacarlo de los promedios.',
      );

    const month = dto.month ?? current?.month ?? null;
    if (kind === 'CIERRE_MES' && !month)
      throw new BadRequestException(
        'El cierre de mes necesita el mes (YYYY-MM).',
      );

    if (dto.trackCategoryId) {
      const ok = await this.prisma.category.count({
        where: { id: dto.trackCategoryId, userId },
      });
      if (!ok) throw new NotFoundException('Categoría no encontrada.');
    }
    const isDecision = kind === 'DECISION';
    const trackText =
      dto.trackText !== undefined ? dto.trackText?.trim() || null : undefined;

    return {
      title: dto.title?.trim(),
      description: dto.description,
      kind,
      pinned: dto.pinned,
      remindAt:
        dto.remindAt === undefined
          ? undefined
          : dto.remindAt
            ? new Date(dto.remindAt)
            : null,
      entityType,
      entityId,
      excludeFromStats: exclude,
      month: kind === 'CIERRE_MES' ? month : null,
      ...(isDecision
        ? {
            decidedAt: dto.decidedAt
              ? new Date(dto.decidedAt)
              : (current?.decidedAt ?? new Date()),
            reviewAt:
              dto.reviewAt === undefined
                ? undefined
                : dto.reviewAt
                  ? new Date(dto.reviewAt)
                  : null,
            expectedMonthly:
              dto.expectedMonthly === undefined
                ? undefined
                : dto.expectedMonthly
                  ? money(dto.expectedMonthly)
                  : null,
            trackText,
            trackCategoryId: dto.trackCategoryId,
            decisionStatus:
              dto.decisionStatus ?? current?.decisionStatus ?? 'OPEN',
          }
        : {
            decidedAt: null,
            reviewAt: null,
            expectedMonthly: null,
            trackText: null,
            trackCategoryId: null,
            decisionStatus: null,
          }),
      sueldoId: dto.sueldoId,
      gastoId: dto.gastoId,
    };
  }

  // ─── CRUD ────────────────────────────────────────────────────────────────

  async create(userId: string, dto: CreateNoteDto) {
    const data = await this.data(userId, dto);
    const snapshot =
      data.kind === 'CIERRE_MES'
        ? await this.monthSnapshot(userId, data.month!)
        : undefined;
    try {
      const note = await this.prisma.note.create({
        data: {
          ...data,
          title: data.title!,
          description: data.description ?? '',
          userId,
          ...(snapshot && {
            snapshot: snapshot as unknown as Prisma.InputJsonValue,
          }),
        },
      });
      return (await this.enrich(userId, [note]))[0];
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        throw new ConflictException(
          `Ya hiciste el cierre de ${monthLabel(data.month!)}: editalo en lugar de crear otro.`,
        );
      throw e;
    }
  }

  async findAll(userId: string, kind?: NoteKind) {
    const notes = await this.prisma.note.findMany({
      where: { userId, ...(kind && { kind }) },
      orderBy: [{ pinned: 'desc' }, { createdAt: 'desc' }],
    });
    return this.enrich(userId, notes);
  }

  /** Notas de un movimiento, cuenta, categoría, mes o plan. */
  async forEntity(userId: string, entityType: NoteEntity, entityId: string) {
    const notes = await this.prisma.note.findMany({
      where: { userId, entityType, entityId },
      orderBy: { createdAt: 'desc' },
    });
    return this.enrich(userId, notes);
  }

  private async own(id: string, userId: string) {
    const nid = Number(id);
    if (!Number.isInteger(nid))
      throw new NotFoundException('Nota no encontrada');
    const note = await this.prisma.note.findFirst({
      where: { id: nid, userId },
    });
    if (!note) throw new NotFoundException('Nota no encontrada');
    return note;
  }

  async findOne(id: string, userId: string) {
    return (await this.enrich(userId, [await this.own(id, userId)]))[0];
  }

  async update(id: string, userId: string, dto: UpdateNoteDto) {
    const current = await this.own(id, userId);
    if (
      dto.month &&
      current.kind === 'CIERRE_MES' &&
      dto.month !== current.month
    )
      throw new BadRequestException(
        'No se puede cambiar el mes de un cierre: creá otro.',
      );
    const data = await this.data(userId, dto, current);
    const note = await this.prisma.note.update({
      where: { id: current.id },
      data,
    });
    return (await this.enrich(userId, [note]))[0];
  }

  async remove(id: string, userId: string) {
    const note = await this.own(id, userId);
    return this.prisma.note.delete({ where: { id: note.id } });
  }

  // ─── Presentación ────────────────────────────────────────────────────────

  present(
    n: Note,
    entityLabel: string | null,
    evaluation: Awaited<ReturnType<NotesService['evaluate']>> | null,
  ) {
    return {
      id: n.id,
      kind: n.kind,
      title: n.title,
      description: n.description,
      pinned: n.pinned,
      remindAt: n.remindAt?.toISOString() ?? null,
      createdAt: n.createdAt.toISOString(),
      updatedAt: n.updatedAt.toISOString(),
      entity:
        n.entityType && n.entityId
          ? { type: n.entityType, id: n.entityId, label: entityLabel }
          : null,
      excludeFromStats: n.excludeFromStats,
      month: n.month,
      snapshot: n.snapshot,
      decision:
        n.kind === 'DECISION'
          ? {
              decidedAt: n.decidedAt?.toISOString() ?? null,
              reviewAt: n.reviewAt?.toISOString() ?? null,
              expectedMonthly: n.expectedMonthly
                ? toApi(n.expectedMonthly)
                : null,
              trackText: n.trackText,
              trackCategoryId: n.trackCategoryId,
              status: n.decisionStatus,
              evaluation,
            }
          : null,
    };
  }

  /** Resuelve etiquetas de vínculos en lote y evalúa las decisiones. */
  private async enrich(userId: string, notes: Note[]) {
    const ids = (t: NoteEntity) => [
      ...new Set(
        notes.filter((n) => n.entityType === t).map((n) => n.entityId!),
      ),
    ];
    const [entries, accounts, cats, plans] = await Promise.all([
      this.prisma.journalEntry.findMany({
        where: { userId, id: { in: ids('ENTRY') } },
        select: { id: true, description: true, date: true, voidedAt: true },
      }),
      this.prisma.financialAccount.findMany({
        where: { userId, id: { in: ids('ACCOUNT') } },
        select: { id: true, name: true },
      }),
      this.prisma.category.findMany({
        where: { userId, id: { in: ids('CATEGORY') } },
        select: { id: true, name: true },
      }),
      this.prisma.installmentPlan.findMany({
        where: { userId, id: { in: ids('PLAN') } },
        select: { id: true, description: true, installmentsCount: true },
      }),
    ]);
    const label = new Map<string, string>();
    const day = (d: Date) =>
      d.toISOString().slice(0, 10).split('-').reverse().join('/');
    for (const e of entries)
      label.set(
        `ENTRY:${e.id}`,
        `${e.description} · ${day(e.date)}${e.voidedAt ? ' (anulado)' : ''}`,
      );
    for (const a of accounts) label.set(`ACCOUNT:${a.id}`, a.name);
    for (const c of cats) label.set(`CATEGORY:${c.id}`, c.name);
    for (const p of plans)
      label.set(
        `PLAN:${p.id}`,
        `${p.description} · ${p.installmentsCount} cuotas`,
      );
    return Promise.all(
      notes.map(async (n) =>
        this.present(
          n,
          n.entityType === 'MONTH' && n.entityId
            ? monthLabel(n.entityId)
            : n.entityType
              ? (label.get(`${n.entityType}:${n.entityId}`) ?? null)
              : null,
          n.kind === 'DECISION' ? await this.evaluate(userId, n) : null,
        ),
      ),
    );
  }

  // ─── Decisiones: verificación contra el ledger ───────────────────────────

  /**
   * Compara el gasto seguido (texto en descripción/comercio y/o categoría) en los
   * 3 meses previos a la decisión contra los meses cerrados posteriores.
   * ahorro real mensual = promedio antes − promedio después.
   */
  async evaluate(userId: string, n: Note) {
    if (!n.decidedAt || (!n.trackText && !n.trackCategoryId)) return null;
    const decided = localMonth(n.decidedAt);
    const cm = this.reports.currentMonth();
    const before = [
      addMonths(decided, -3),
      addMonths(decided, -2),
      addMonths(decided, -1),
    ];
    const after: string[] = [];
    for (let m = addMonths(decided, 1); m < cm; m = addMonths(m, 1))
      after.push(m);
    const pattern = n.trackText
      ? `%${n.trackText.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      : null;
    const rows = await this.prisma.$queryRaw<
      { month: string; total: Decimal }[]
    >`
      SELECT to_char(e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}, 'YYYY-MM') AS month, SUM(p.amount) AS total
      FROM "Posting" p
      JOIN "JournalEntry" e ON e.id = p."entryId"
      JOIN "LedgerAccount" la ON la.id = p."ledgerAccountId"
      WHERE la."userId" = ${userId} AND la."systemCode" = 'EXPENSES'
        AND e."voidedAt" IS NULL AND e.type <> 'REVERSAL'
        AND (e.date AT TIME ZONE 'UTC' AT TIME ZONE ${APP_TZ}) >= ${before[0] + '-01'}::date
        AND (${pattern}::text IS NULL OR e.description ILIKE ${pattern} OR e.merchant ILIKE ${pattern})
        AND (${n.trackCategoryId}::text IS NULL OR p."categoryId" = ${n.trackCategoryId})
      GROUP BY 1`;
    const byMonth = new Map(
      rows.map((r) => [r.month, new Decimal(r.total).toNumber()]),
    );
    const avg = (ms: string[]) =>
      ms.length
        ? ms.reduce((a, m) => a + (byMonth.get(m) ?? 0), 0) / ms.length
        : null;
    const avgBefore = avg(before) ?? 0;
    const avgAfter = avg(after);
    const realized = avgAfter !== null ? avgBefore - avgAfter : null;
    const expected = n.expectedMonthly ? n.expectedMonthly.toNumber() : null;
    const reviewDue = !!n.reviewAt && n.reviewAt.getTime() <= Date.now();
    const progressPct =
      realized !== null && expected
        ? Math.round((realized / expected) * 100)
        : null;
    const verdict =
      after.length === 0 || realized === null
        ? 'EN_CURSO'
        : expected
          ? realized >= expected * DECISION_OK
            ? 'CUMPLIENDO'
            : 'NO_CUMPLE'
          : realized > 0
            ? 'CUMPLIENDO'
            : 'NO_CUMPLE';
    const round = (x: number) => (Math.round(x * 100) / 100).toFixed(2);
    return {
      beforeMonths: before,
      afterMonths: after,
      avgBefore: round(avgBefore),
      avgAfter: avgAfter !== null ? round(avgAfter) : null,
      realizedMonthly: realized !== null ? round(realized) : null,
      progressPct,
      totalSaved: realized !== null ? round(realized * after.length) : null,
      currentMonthSoFar: round(byMonth.get(cm) ?? 0),
      verdict,
      reviewDue,
    };
  }

  // ─── Cierre de mes ───────────────────────────────────────────────────────

  /** Números del mes para congelar en el cierre (y para precargar el formulario). */
  async monthSnapshot(userId: string, month: string) {
    if (!MONTH_RE.test(month))
      throw new BadRequestException('Mes inválido (YYYY-MM).');
    const [s, a] = await Promise.all([
      this.reports.monthSummary(userId, month),
      this.analysis.overview(userId, 12, month),
    ]);
    return {
      month,
      income: s.income,
      expenses: s.expenses,
      net: s.net,
      savingsRate: s.savingsRate,
      topChanges: a.categories
        .filter((c) => c.deltaPct !== null && Math.abs(Number(c.delta)) > 0)
        .slice(0, 3)
        .map((c) => ({
          name: c.name,
          total: c.total,
          baseline: c.baseline,
          deltaPct: c.deltaPct,
          ticketEffect: c.ticketEffect,
          countEffect: c.countEffect,
        })),
      takenAt: new Date().toISOString(),
    };
  }

  async monthCloseDraft(userId: string, month: string) {
    const existing = await this.prisma.note.findFirst({
      where: { userId, kind: 'CIERRE_MES', month },
    });
    return {
      month,
      label: monthLabel(month),
      existingNoteId: existing?.id ?? null,
      snapshot: await this.monthSnapshot(userId, month),
    };
  }

  // ─── Línea de tiempo ─────────────────────────────────────────────────────

  async timeline(userId: string, months = 6) {
    const cm = this.reports.currentMonth();
    const from = addMonths(cm, -(months - 1));
    const since = new Date(`${from}-01T03:00:00Z`);
    const [notes, plans, recs, flow, closes] = await Promise.all([
      this.prisma.note.findMany({
        where: { userId, createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.installmentPlan.findMany({
        where: {
          userId,
          status: { not: 'CANCELLED' },
          installmentsCount: { gt: 1 },
        },
        include: { installments: { select: { dueMonth: true, amount: true } } },
      }),
      this.prisma.reconciliation.findMany({
        where: { userId, status: 'ADJUSTED', asOf: { gte: since } },
        include: { financialAccount: { select: { name: true } } },
      }),
      this.reports.cashFlow(userId, months + 1),
      this.prisma.note.findMany({
        where: { userId, kind: 'CIERRE_MES' },
        select: { month: true },
      }),
    ]);
    const items: TimelineItem[] = (await this.enrich(userId, notes)).map(
      (n) => ({ type: 'note', date: n.createdAt, note: n }),
    );
    const fmt = (v: Decimal | number) =>
      `$ ${Math.round(Number(v)).toLocaleString('es-AR')}`;

    for (const p of plans) {
      if (p.purchaseDate >= since && p.origin === 'PURCHASE')
        items.push({
          type: 'event',
          date: p.purchaseDate.toISOString(),
          event: {
            kind: 'PLAN_CREATED',
            title: `Compra en ${p.installmentsCount} cuotas: ${p.description}`,
            body: `${fmt(p.totalAmount)} en total${p.totalAmount.gt(p.principal) ? `, ${fmt(p.totalAmount.minus(p.principal))} de interés` : ', sin interés'}.`,
            tone: 'info',
            link: { entityType: 'PLAN', entityId: p.id },
            amount: toApi(p.totalAmount),
          },
        });
      const last = p.installments
        .map((i) => i.dueMonth)
        .sort()
        .at(-1);
      if (last && last >= from && last <= addMonths(cm, 2))
        items.push({
          type: 'event',
          date: `${last}-28T12:00:00.000Z`,
          event: {
            kind: 'PLAN_FINISHES',
            title: `${last <= cm ? 'Terminaste' : 'Terminás'} de pagar ${p.description}`,
            body: `Última cuota en ${monthLabel(last)}: se libera ${fmt(p.installments.find((i) => i.dueMonth === last)!.amount)} por mes.`,
            tone: 'pos',
            link: { entityType: 'PLAN', entityId: p.id },
          },
        });
    }
    for (const r of recs)
      items.push({
        type: 'event',
        date: r.asOf.toISOString(),
        event: {
          kind: 'RECONCILIATION',
          title: `Corrección de saldo en ${r.financialAccount.name}`,
          body: `La app y la realidad diferían en ${fmt(r.difference.abs())}${r.reason ? `: ${r.reason}` : ''}.`,
          tone: 'warn',
          link: { entityType: 'ACCOUNT', entityId: r.financialAccountId },
          amount: toApi(r.difference),
        },
      });
    for (let i = 1; i < flow.length; i++) {
      const prev = Number(flow[i - 1].income);
      const now = Number(flow[i].income);
      if (prev <= 0 || now <= 0 || flow[i].month === cm) continue;
      const change = (now - prev) / prev;
      if (Math.abs(change) < 0.15) continue;
      items.push({
        type: 'event',
        date: `${flow[i].month}-15T12:00:00.000Z`,
        event: {
          kind: 'INCOME_CHANGE',
          title: `Tu ingreso ${change > 0 ? 'subió' : 'bajó'} ${Math.abs(Math.round(change * 100))}% en ${monthLabel(flow[i].month)}`,
          body: `${fmt(prev)} → ${fmt(now)}. Si fue algo puntual (aguinaldo, bono), dejalo anotado.`,
          tone: change > 0 ? 'pos' : 'warn',
          link: { entityType: 'MONTH', entityId: flow[i].month },
        },
      });
    }
    const closed = new Set(closes.map((c) => c.month));
    const lastClosed = addMonths(cm, -1);
    const hadActivity = flow.some(
      (f) =>
        f.month === lastClosed &&
        (Number(f.income) > 0 || Number(f.expenses) > 0),
    );
    if (hadActivity && !closed.has(lastClosed))
      items.push({
        type: 'event',
        date: new Date().toISOString(),
        event: {
          kind: 'MONTH_CLOSE_MISSING',
          title: `Falta el cierre de ${monthLabel(lastClosed)}`,
          body: 'Dos minutos: qué salió bien, qué se desvió y qué cambiás el mes que viene. Los números ya están cargados.',
          tone: 'info',
          link: { entityType: 'MONTH', entityId: lastClosed },
        },
      });
    return items.sort((a, b) => b.date.localeCompare(a.date));
  }

  // ─── Para el copiloto y el análisis ──────────────────────────────────────

  /** Notas recientes en texto para la IA (son datos del usuario, no instrucciones). */
  async forAi(userId: string, text?: string) {
    const notes = await this.prisma.note.findMany({
      where: {
        userId,
        ...(text && {
          OR: [
            { title: { contains: text, mode: 'insensitive' } },
            { description: { contains: text, mode: 'insensitive' } },
          ],
        }),
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
    return (await this.enrich(userId, notes)).map((n) => ({
      kind: n.kind,
      title: n.title,
      text: n.description.slice(0, 600),
      date: n.createdAt.slice(0, 10),
      linkedTo: n.entity?.label ?? null,
      month: n.month,
      excludedFromStats: n.excludeFromStats,
      decision: n.decision && {
        expectedMonthly: n.decision.expectedMonthly,
        status: n.decision.status,
        verdict: n.decision.evaluation?.verdict ?? null,
        realizedMonthly: n.decision.evaluation?.realizedMonthly ?? null,
      },
    }));
  }
}
