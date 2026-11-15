-- CreateEnum
CREATE TYPE "AccountType" AS ENUM ('CASH', 'WALLET', 'BANK', 'SAVINGS', 'INVESTMENT', 'CREDIT_CARD');

-- CreateEnum
CREATE TYPE "LedgerAccountKind" AS ENUM ('ASSET', 'LIABILITY', 'INCOME', 'EXPENSE', 'EQUITY');

-- CreateEnum
CREATE TYPE "SystemLedgerCode" AS ENUM ('EXPENSES', 'INCOME', 'OPENING_BALANCE', 'RECONCILIATION');

-- CreateEnum
CREATE TYPE "CategoryKind" AS ENUM ('EXPENSE', 'INCOME');

-- CreateEnum
CREATE TYPE "EntryType" AS ENUM ('OPENING_BALANCE', 'INCOME', 'EXPENSE', 'TRANSFER', 'RECONCILIATION_ADJUSTMENT', 'REVERSAL');

-- CreateEnum
CREATE TYPE "ReconciliationStatus" AS ENUM ('BALANCED', 'ADJUSTED', 'REVERSED');

-- CreateTable
CREATE TABLE "FinancialAccount" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "AccountType" NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'ARS',
    "institution" TEXT,
    "color" TEXT,
    "icon" TEXT,
    "openingBalance" DECIMAL(19,4) NOT NULL DEFAULT 0,
    "creditLimit" DECIMAL(19,4),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isLegacyDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FinancialAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerAccount" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "LedgerAccountKind" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "systemCode" "SystemLedgerCode",
    "financialAccountId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Category" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "CategoryKind" NOT NULL,
    "slug" TEXT,
    "name" TEXT NOT NULL,
    "color" TEXT,
    "icon" TEXT,
    "parentId" TEXT,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JournalEntry" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "EntryType" NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "description" TEXT NOT NULL,
    "merchant" TEXT,
    "notes" TEXT,
    "needsReview" BOOLEAN NOT NULL DEFAULT false,
    "idempotencyKey" TEXT,
    "reversesId" TEXT,
    "voidedAt" TIMESTAMP(3),
    "supersedesId" TEXT,
    "reconciliationId" TEXT,
    "legacyGastoId" TEXT,
    "legacySueldoId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JournalEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Posting" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "ledgerAccountId" TEXT NOT NULL,
    "amount" DECIMAL(19,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "categoryId" TEXT,
    "description" TEXT,
    "quantity" DECIMAL(19,4),
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "Posting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Reconciliation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "financialAccountId" TEXT NOT NULL,
    "asOf" TIMESTAMP(3) NOT NULL,
    "computedBalance" DECIMAL(19,4) NOT NULL,
    "observedBalance" DECIMAL(19,4) NOT NULL,
    "difference" DECIMAL(19,4) NOT NULL,
    "status" "ReconciliationStatus" NOT NULL,
    "reason" TEXT,
    "notes" TEXT,
    "reversedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Reconciliation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseTemplate" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "merchant" TEXT,
    "financialAccountId" TEXT,
    "lines" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FinancialAccount_userId_isActive_idx" ON "FinancialAccount"("userId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "FinancialAccount_userId_name_key" ON "FinancialAccount"("userId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerAccount_financialAccountId_key" ON "LedgerAccount"("financialAccountId");

-- CreateIndex
CREATE INDEX "LedgerAccount_userId_idx" ON "LedgerAccount"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerAccount_userId_systemCode_currency_key" ON "LedgerAccount"("userId", "systemCode", "currency");

-- CreateIndex
CREATE INDEX "Category_userId_kind_idx" ON "Category"("userId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "Category_userId_kind_slug_key" ON "Category"("userId", "kind", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "JournalEntry_reversesId_key" ON "JournalEntry"("reversesId");

-- CreateIndex
CREATE UNIQUE INDEX "JournalEntry_supersedesId_key" ON "JournalEntry"("supersedesId");

-- CreateIndex
CREATE UNIQUE INDEX "JournalEntry_reconciliationId_key" ON "JournalEntry"("reconciliationId");

-- CreateIndex
CREATE INDEX "JournalEntry_legacyGastoId_idx" ON "JournalEntry"("legacyGastoId");

-- CreateIndex
CREATE INDEX "JournalEntry_legacySueldoId_idx" ON "JournalEntry"("legacySueldoId");

-- CreateIndex
CREATE INDEX "JournalEntry_userId_date_idx" ON "JournalEntry"("userId", "date");

-- CreateIndex
CREATE INDEX "JournalEntry_userId_type_date_idx" ON "JournalEntry"("userId", "type", "date");

-- CreateIndex
CREATE UNIQUE INDEX "JournalEntry_userId_idempotencyKey_key" ON "JournalEntry"("userId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "Posting_ledgerAccountId_idx" ON "Posting"("ledgerAccountId");

-- CreateIndex
CREATE INDEX "Posting_entryId_idx" ON "Posting"("entryId");

-- CreateIndex
CREATE INDEX "Posting_categoryId_idx" ON "Posting"("categoryId");

-- CreateIndex
CREATE INDEX "Reconciliation_userId_financialAccountId_asOf_idx" ON "Reconciliation"("userId", "financialAccountId", "asOf");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseTemplate_userId_name_key" ON "PurchaseTemplate"("userId", "name");

-- CreateIndex
CREATE INDEX "AuditLog_userId_entityType_entityId_idx" ON "AuditLog"("userId", "entityType", "entityId");

-- CreateIndex
CREATE INDEX "AuditLog_userId_createdAt_idx" ON "AuditLog"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "FinancialAccount" ADD CONSTRAINT "FinancialAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerAccount" ADD CONSTRAINT "LedgerAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerAccount" ADD CONSTRAINT "LedgerAccount_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "FinancialAccount"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Category" ADD CONSTRAINT "Category_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Category" ADD CONSTRAINT "Category_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Category"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "JournalEntry"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "JournalEntry"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_reconciliationId_fkey" FOREIGN KEY ("reconciliationId") REFERENCES "Reconciliation"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Posting" ADD CONSTRAINT "Posting_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "JournalEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Posting" ADD CONSTRAINT "Posting_ledgerAccountId_fkey" FOREIGN KEY ("ledgerAccountId") REFERENCES "LedgerAccount"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Posting" ADD CONSTRAINT "Posting_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Reconciliation" ADD CONSTRAINT "Reconciliation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Reconciliation" ADD CONSTRAINT "Reconciliation_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "FinancialAccount"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseTemplate" ADD CONSTRAINT "PurchaseTemplate_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseTemplate" ADD CONSTRAINT "PurchaseTemplate_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "FinancialAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ═══════════════════════════════════════════════════════════════════════════
-- Invariantes contables garantizadas por la base de datos.
-- ═══════════════════════════════════════════════════════════════════════════

-- Un posting nunca vale 0.
ALTER TABLE "Posting" ADD CONSTRAINT "Posting_amount_nonzero" CHECK ("amount" <> 0);

-- Diferencia de conciliación consistente.
ALTER TABLE "Reconciliation" ADD CONSTRAINT "Reconciliation_difference_consistent"
  CHECK ("difference" = "observedBalance" - "computedBalance");

-- Cada LedgerAccount de sistema no tiene cuenta financiera, y viceversa.
ALTER TABLE "LedgerAccount" ADD CONSTRAINT "LedgerAccount_system_xor_financial"
  CHECK (("systemCode" IS NULL) <> ("financialAccountId" IS NULL));

-- Los postings son inmutables: las correcciones se hacen con entries de reverso.
CREATE FUNCTION posting_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'LEDGER_IMMUTABLE: los postings no se modifican; usá un reverso'
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER posting_no_update BEFORE UPDATE ON "Posting"
  FOR EACH ROW EXECUTE FUNCTION posting_immutable();

-- La moneda del posting coincide con la de su cuenta contable.
CREATE FUNCTION posting_currency_matches() RETURNS trigger AS $$
DECLARE acc_currency CHAR(3);
BEGIN
  SELECT "currency" INTO acc_currency FROM "LedgerAccount" WHERE "id" = NEW."ledgerAccountId";
  IF acc_currency IS DISTINCT FROM NEW."currency" THEN
    RAISE EXCEPTION 'LEDGER_CURRENCY_MISMATCH: posting % vs cuenta %', NEW."currency", acc_currency
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER posting_currency_check BEFORE INSERT ON "Posting"
  FOR EACH ROW EXECUTE FUNCTION posting_currency_matches();

-- Partida doble: al hacer COMMIT, cada entry tiene ≥ 2 postings y suma 0 por moneda.
CREATE FUNCTION journal_entry_balanced() RETURNS trigger AS $$
DECLARE
  eid TEXT;
  n INT;
  unbalanced RECORD;
BEGIN
  IF TG_TABLE_NAME = 'Posting' THEN
    eid := COALESCE(NEW."entryId", OLD."entryId");
  ELSE
    eid := COALESCE(NEW."id", OLD."id");
  END IF;

  -- Entry borrado (p. ej. cascada al eliminar la cuenta de usuario): nada que validar.
  IF NOT EXISTS (SELECT 1 FROM "JournalEntry" WHERE "id" = eid) THEN
    RETURN NULL;
  END IF;

  SELECT count(*) INTO n FROM "Posting" WHERE "entryId" = eid;
  IF n < 2 THEN
    RAISE EXCEPTION 'LEDGER_UNBALANCED: el asiento % tiene % postings (mínimo 2)', eid, n
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT "currency", sum("amount") AS total INTO unbalanced
    FROM "Posting" WHERE "entryId" = eid
    GROUP BY "currency" HAVING sum("amount") <> 0 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'LEDGER_UNBALANCED: el asiento % suma % en %', eid, unbalanced.total, unbalanced.currency
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER posting_balanced
  AFTER INSERT OR DELETE ON "Posting"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_balanced();

CREATE CONSTRAINT TRIGGER entry_has_postings
  AFTER INSERT ON "JournalEntry"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_balanced();

-- Como máximo una cuenta legacy por usuario.
CREATE UNIQUE INDEX "FinancialAccount_one_legacy_default"
  ON "FinancialAccount" ("userId") WHERE "isLegacyDefault";

-- Una fila legacy tiene como máximo un asiento vigente.
CREATE UNIQUE INDEX "JournalEntry_active_legacyGasto"
  ON "JournalEntry" ("legacyGastoId") WHERE "legacyGastoId" IS NOT NULL AND "voidedAt" IS NULL;
CREATE UNIQUE INDEX "JournalEntry_active_legacySueldo"
  ON "JournalEntry" ("legacySueldoId") WHERE "legacySueldoId" IS NOT NULL AND "voidedAt" IS NULL;
