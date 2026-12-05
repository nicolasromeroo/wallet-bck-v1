import { BadRequestException, Injectable } from '@nestjs/common';
import { Tx } from 'src/ledger/ledger.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { Decimal, money } from 'src/ledger/money';
import { APP_TZ } from 'src/reports/reports.service';
import { InstallmentsInputDto } from './dto/cards.dto';
import {
  buildSchedule,
  resolveTotal,
  statementDueMonth,
} from './installments.math';

/** Lo necesario para crear un plan de cuotas una vez posteado el asiento. */
export interface PlanSpec {
  financialAccountId: string;
  currency: string;
  description: string;
  merchant: string | null;
  purchaseDate: Date;
  principal: Decimal;
  totalAmount: Decimal;
  count: number;
  firstDueMonth: string;
}

/** Marca para reconocer el renglón de intereses que genera la app dentro de una compra. */
export const INTEREST_TAG = 'cuotas:interes';

/** Un recargo mayor a 5× el precio es casi seguro un error de tipeo. */
const MAX_TOTAL_FACTOR = 5;

/**
 * Persistencia de planes de cuotas dentro de la transacción del asiento.
 * Lo usa TransactionsService: crear, editar y anular una compra con tarjeta
 * mantiene el plan sincronizado de forma atómica.
 */
@Injectable()
export class InstallmentsService {
  /**
   * Plan para una compra. Toda compra con tarjeta tiene plan (1 cuota si se pagó
   * en un pago): así el resumen estimado de cada mes incluye todo lo comprado.
   */
  planForExpense(
    acc: {
      id: string;
      type: string;
      currency: string;
      closingDay: number | null;
      dueDay: number | null;
    },
    principal: Decimal,
    date: Date,
    description: string,
    merchant: string | null,
    input?: InstallmentsInputDto,
  ): PlanSpec | null {
    if (acc.type !== 'CREDIT_CARD') {
      if (input && input.count > 1)
        throw new BadRequestException(
          'Las cuotas solo aplican a compras con tarjeta de crédito.',
        );
      return null;
    }
    if (input?.installmentAmount && input?.totalAmount)
      throw new BadRequestException(
        'Indicá el valor de la cuota o el total financiado, no ambos.',
      );
    const count = input?.count ?? 1;
    const totalAmount = resolveTotal(principal, count, input ?? {});
    if (totalAmount.lt(principal))
      throw new BadRequestException(
        'El total en cuotas no puede ser menor al precio de contado. Si hay descuento por pagar en cuotas, cargá como precio el valor final.',
      );
    if (totalAmount.gt(principal.times(MAX_TOTAL_FACTOR)))
      throw new BadRequestException(
        'El total en cuotas es más de 5 veces el precio: revisá los importes.',
      );
    return {
      financialAccountId: acc.id,
      currency: acc.currency,
      description,
      merchant,
      purchaseDate: date,
      principal,
      totalAmount,
      count,
      firstDueMonth:
        input?.firstDueMonth ??
        statementDueMonth(date, APP_TZ, acc.closingDay, acc.dueDay),
    };
  }

  async createPlan(
    tx: Tx,
    userId: string,
    entryId: string | null,
    spec: PlanSpec,
    origin: 'PURCHASE' | 'EXISTING',
    paid: Map<
      number,
      { paidAt: Date; paymentEntryId: string | null }
    > = new Map(),
  ) {
    const schedule = buildSchedule(
      spec.principal,
      spec.totalAmount,
      spec.count,
      spec.firstDueMonth,
    );
    const allPaid = schedule.every((s) => paid.has(s.number));
    return tx.installmentPlan.create({
      data: {
        userId,
        financialAccountId: spec.financialAccountId,
        origin,
        entryId,
        description: spec.description,
        merchant: spec.merchant,
        purchaseDate: spec.purchaseDate,
        currency: spec.currency,
        principal: spec.principal,
        totalAmount: spec.totalAmount,
        installmentsCount: spec.count,
        firstDueMonth: spec.firstDueMonth,
        status: allPaid ? 'COMPLETED' : 'ACTIVE',
        installments: {
          create: schedule.map((s) => ({
            number: s.number,
            dueMonth: s.dueMonth,
            amount: s.amount,
            principalPart: s.principalPart,
            interestPart: s.interestPart,
            paidAt: paid.get(s.number)?.paidAt ?? null,
            paymentEntryId: paid.get(s.number)?.paymentEntryId ?? null,
          })),
        },
      },
      include: { installments: { orderBy: { number: 'asc' } } },
    });
  }

  /**
   * Edición de una compra: el asiento viejo queda anulado y hay uno nuevo. El plan
   * se rehace contra el nuevo asiento conservando qué cuotas ya estaban pagadas.
   */
  async rebuildForEdit(
    tx: Tx,
    userId: string,
    oldEntryId: string,
    newEntryId: string,
    spec: PlanSpec | null,
  ) {
    const old = await tx.installmentPlan.findUnique({
      where: { entryId: oldEntryId },
      include: { installments: true },
    });
    const paid = new Map(
      (old?.installments ?? [])
        .filter((i) => i.paidAt)
        .map((i) => [
          i.number,
          { paidAt: i.paidAt!, paymentEntryId: i.paymentEntryId },
        ]),
    );
    if (old) await tx.installmentPlan.delete({ where: { id: old.id } });
    if (!spec) return null;
    if ([...paid.keys()].some((n) => n > spec.count)) {
      throw new BadRequestException(
        `Ya hay ${paid.size} cuota(s) pagada(s): no podés dejar menos cuotas que esas.`,
      );
    }
    return this.createPlan(tx, userId, newEntryId, spec, 'PURCHASE', paid);
  }

  /** Al anular el asiento (compra o deuda pendiente), el plan deja de contar. */
  async cancelForEntry(tx: Tx, entryId: string) {
    await tx.installmentPlan.updateMany({
      where: { entryId, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
  }

  /** Resumen del plan para mostrar junto a la compra (edición, detalle). */
  async summaryForEntry(client: Tx | PrismaService, entryId: string) {
    const p = await client.installmentPlan.findUnique({
      where: { entryId },
      include: { installments: { orderBy: { number: 'asc' } } },
    });
    if (!p) return null;
    return {
      id: p.id,
      count: p.installmentsCount,
      principal: p.principal.toFixed(2),
      totalAmount: p.totalAmount.toFixed(2),
      interest: p.totalAmount.minus(p.principal).toFixed(2),
      firstDueMonth: p.firstDueMonth,
      installmentAmount: (p.installments.at(-1)?.amount ?? money(0)).toFixed(2),
      paidCount: p.installments.filter((i) => i.paidAt).length,
      status: p.status,
    };
  }
}
