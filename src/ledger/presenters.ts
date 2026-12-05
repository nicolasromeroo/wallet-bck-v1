import type { EntryWithPostings } from './ledger.service';
import { Decimal, ZERO, sum, toApi } from './money';

/**
 * Forma pública de un asiento. Oculta la mecánica contable: el usuario ve
 * "cuenta", "líneas por categoría" y "total", no débitos y créditos.
 */
export function presentEntry(e: EntryWithPostings) {
  const accountPostings = e.postings.filter(
    (p) => p.ledgerAccount.financialAccountId,
  );
  const categoryPostings = e.postings.filter(
    (p) =>
      p.ledgerAccount.systemCode === 'EXPENSES' ||
      p.ledgerAccount.systemCode === 'INCOME',
  );
  // Un cambio de moneda tiene postings en dos monedas: el total se expresa en la primera.
  const currency = e.postings[0]?.currency ?? 'ARS';
  const positives = e.postings
    .filter((p) => p.currency === currency)
    .map((p) => p.amount)
    .filter((a) => a.gt(0));

  return {
    id: e.id,
    type: e.type,
    date: e.date.toISOString(),
    description: e.description,
    merchant: e.merchant,
    notes: e.notes,
    needsReview: e.needsReview,
    voided: e.voidedAt !== null,
    voidedAt: e.voidedAt?.toISOString() ?? null,
    reversesId: e.reversesId,
    supersedesId: e.supersedesId,
    reconciliationId: e.reconciliationId,
    createdAt: e.createdAt.toISOString(),
    currency,
    total: toApi(sum(positives)),
    accounts: accountPostings.map((p) => ({
      accountId: p.ledgerAccount.financialAccountId!,
      amount: toApi(p.amount),
    })),
    lines: categoryPostings.map((p) => ({
      postingId: p.id,
      categoryId: p.categoryId,
      category: p.category,
      // Gasto: débito positivo. Ingreso: crédito negativo → se muestra en positivo.
      amount: toApi(
        p.ledgerAccount.systemCode === 'INCOME' ? p.amount.negated() : p.amount,
      ),
      description: p.description,
      quantity: p.quantity ? p.quantity.toString() : null,
      tags: p.tags,
    })),
  };
}

export function presentBalance(kind: 'ASSET' | 'LIABILITY', raw: Decimal) {
  return {
    balance: toApi(raw),
    // Para tarjetas: deuda como número positivo.
    debt: kind === 'LIABILITY' ? toApi(raw.lt(0) ? raw.negated() : ZERO) : null,
  };
}
