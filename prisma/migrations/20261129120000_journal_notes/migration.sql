-- Bitácora: tipo, fijado y recordatorio pasan a columnas (antes iban como JSON dentro
-- de "description"), vínculo genérico a movimiento/cuenta/categoría/mes/plan, cierre
-- de mes con snapshot y decisiones con verificación contra el ledger.

CREATE TYPE "NoteKind" AS ENUM ('DECISION', 'CONTEXTO', 'CIERRE_MES', 'META', 'RECORDATORIO', 'REFLEXION', 'INSIGHT', 'ANALISIS');
CREATE TYPE "NoteEntity" AS ENUM ('ENTRY', 'ACCOUNT', 'CATEGORY', 'MONTH', 'PLAN');
CREATE TYPE "DecisionStatus" AS ENUM ('OPEN', 'CONFIRMED', 'FAILED');

ALTER TABLE "Note" ADD COLUMN     "decidedAt" TIMESTAMP(3),
ADD COLUMN     "decisionStatus" "DecisionStatus",
ADD COLUMN     "entityId" TEXT,
ADD COLUMN     "entityType" "NoteEntity",
ADD COLUMN     "excludeFromStats" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "expectedMonthly" DECIMAL(19,4),
ADD COLUMN     "kind" "NoteKind" NOT NULL DEFAULT 'REFLEXION',
ADD COLUMN     "month" VARCHAR(7),
ADD COLUMN     "pinned" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "remindAt" TIMESTAMP(3),
ADD COLUMN     "reviewAt" TIMESTAMP(3),
ADD COLUMN     "snapshot" JSONB,
ADD COLUMN     "trackCategoryId" TEXT,
ADD COLUMN     "trackText" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX "Note_userId_kind_idx" ON "Note"("userId", "kind");
CREATE INDEX "Note_userId_entityType_entityId_idx" ON "Note"("userId", "entityType", "entityId");
CREATE UNIQUE INDEX "Note_userId_kind_month_key" ON "Note"("userId", "kind", "month");

ALTER TABLE "Note" ADD CONSTRAINT "Note_month_check" CHECK ("month" IS NULL OR "month" ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE "Note" ADD CONSTRAINT "Note_entity_pair_check" CHECK (("entityType" IS NULL) = ("entityId" IS NULL));

-- ── Datos: notas con metadatos en JSON ({"_t":tipo,"_p":fijada,"c":texto,"_remind":fecha}).
-- Fila por fila: una nota que no se pueda leer queda como estaba (no aborta la migración).
DO $$
DECLARE r RECORD; meta JSONB;
BEGIN
  FOR r IN SELECT id, description FROM "Note" WHERE description LIKE '{"_t":%' LOOP
    BEGIN
      meta := r.description::jsonb;
      UPDATE "Note" SET
        kind = CASE WHEN meta->>'_t' IN ('DECISION','CONTEXTO','CIERRE_MES','META','RECORDATORIO','REFLEXION','INSIGHT','ANALISIS')
                    THEN (meta->>'_t')::"NoteKind" ELSE 'REFLEXION' END,
        pinned = COALESCE((meta->>'_p')::boolean, false),
        "remindAt" = CASE WHEN meta->>'_remind' ~ '^\d{4}-\d{2}-\d{2}$'
                          THEN ((meta->>'_remind') || ' 15:00:00')::timestamp END,
        description = COALESCE(meta->>'c', '')
      WHERE id = r.id;
    EXCEPTION WHEN others THEN
      RAISE NOTICE 'Nota % sin migrar (metadatos ilegibles)', r.id;
    END;
  END LOOP;
END $$;

-- ── Vínculos legacy a /gastos y /sueldos → movimiento del ledger equivalente.
UPDATE "Note" n SET "entityType" = 'ENTRY', "entityId" = e.id
FROM "JournalEntry" e
WHERE n."gastoId" IS NOT NULL AND n."entityId" IS NULL
  AND e."legacyGastoId" = n."gastoId" AND e."userId" = n."userId" AND e."voidedAt" IS NULL;

UPDATE "Note" n SET "entityType" = 'ENTRY', "entityId" = e.id
FROM "JournalEntry" e
WHERE n."sueldoId" IS NOT NULL AND n."entityId" IS NULL
  AND e."legacySueldoId" = n."sueldoId" AND e."userId" = n."userId" AND e."voidedAt" IS NULL;
