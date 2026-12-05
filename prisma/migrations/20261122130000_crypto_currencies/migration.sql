-- Monedas de más de 3 letras (USDT y otras stablecoins). CHAR(3) → VARCHAR(10).
-- Los valores existentes ("ARS", "USD") no cambian. ALTER TYPE no dispara los
-- triggers por fila, así que la inmutabilidad de los postings no se ve afectada.
ALTER TABLE "FinancialAccount" ALTER COLUMN "currency" TYPE VARCHAR(10);
ALTER TABLE "LedgerAccount"    ALTER COLUMN "currency" TYPE VARCHAR(10);
ALTER TABLE "Posting"          ALTER COLUMN "currency" TYPE VARCHAR(10);

CREATE OR REPLACE FUNCTION posting_currency_matches() RETURNS trigger AS $$
DECLARE acc_currency VARCHAR(10);
BEGIN
  SELECT "currency" INTO acc_currency FROM "LedgerAccount" WHERE "id" = NEW."ledgerAccountId";
  IF acc_currency IS DISTINCT FROM NEW."currency" THEN
    RAISE EXCEPTION 'LEDGER_CURRENCY_MISMATCH: posting % vs cuenta %', NEW."currency", acc_currency
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
