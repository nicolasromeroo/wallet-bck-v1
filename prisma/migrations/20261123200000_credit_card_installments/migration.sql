-- Tarjetas de crédito: día de cierre/vencimiento, planes de cuotas y cronograma.
-- Ver el comentario del bloque "Tarjetas de crédito" en schema.prisma para el criterio contable.

-- CreateEnum
CREATE TYPE "InstallmentPlanOrigin" AS ENUM ('PURCHASE', 'EXISTING');

-- CreateEnum
CREATE TYPE "InstallmentPlanStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'CANCELLED');

-- AlterTable
ALTER TABLE "FinancialAccount" ADD COLUMN     "closingDay" INTEGER,
ADD COLUMN     "dueDay" INTEGER;

-- CreateTable
CREATE TABLE "InstallmentPlan" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "financialAccountId" TEXT NOT NULL,
    "origin" "InstallmentPlanOrigin" NOT NULL,
    "entryId" TEXT,
    "description" TEXT NOT NULL,
    "merchant" TEXT,
    "purchaseDate" TIMESTAMP(3) NOT NULL,
    "currency" VARCHAR(10) NOT NULL,
    "principal" DECIMAL(19,4) NOT NULL,
    "totalAmount" DECIMAL(19,4) NOT NULL,
    "installmentsCount" INTEGER NOT NULL,
    "firstDueMonth" VARCHAR(7) NOT NULL,
    "status" "InstallmentPlanStatus" NOT NULL DEFAULT 'ACTIVE',
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstallmentPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Installment" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "dueMonth" VARCHAR(7) NOT NULL,
    "amount" DECIMAL(19,4) NOT NULL,
    "principalPart" DECIMAL(19,4) NOT NULL,
    "interestPart" DECIMAL(19,4) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "paymentEntryId" TEXT,

    CONSTRAINT "Installment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InstallmentPlan_entryId_key" ON "InstallmentPlan"("entryId");

-- CreateIndex
CREATE INDEX "InstallmentPlan_userId_financialAccountId_status_idx" ON "InstallmentPlan"("userId", "financialAccountId", "status");

-- CreateIndex
CREATE INDEX "Installment_dueMonth_idx" ON "Installment"("dueMonth");

-- CreateIndex
CREATE UNIQUE INDEX "Installment_planId_number_key" ON "Installment"("planId", "number");

-- AddForeignKey
ALTER TABLE "InstallmentPlan" ADD CONSTRAINT "InstallmentPlan_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstallmentPlan" ADD CONSTRAINT "InstallmentPlan_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "FinancialAccount"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstallmentPlan" ADD CONSTRAINT "InstallmentPlan_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "JournalEntry"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Installment" ADD CONSTRAINT "Installment_planId_fkey" FOREIGN KEY ("planId") REFERENCES "InstallmentPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Integridad de datos (la app valida igual, esto es la red de seguridad).
ALTER TABLE "FinancialAccount" ADD CONSTRAINT "FinancialAccount_closingDay_check" CHECK ("closingDay" IS NULL OR "closingDay" BETWEEN 1 AND 31);
ALTER TABLE "FinancialAccount" ADD CONSTRAINT "FinancialAccount_dueDay_check" CHECK ("dueDay" IS NULL OR "dueDay" BETWEEN 1 AND 31);
ALTER TABLE "InstallmentPlan" ADD CONSTRAINT "InstallmentPlan_count_check" CHECK ("installmentsCount" BETWEEN 1 AND 72);
ALTER TABLE "InstallmentPlan" ADD CONSTRAINT "InstallmentPlan_amounts_check" CHECK ("principal" > 0 AND "totalAmount" >= "principal");
ALTER TABLE "InstallmentPlan" ADD CONSTRAINT "InstallmentPlan_firstDueMonth_check" CHECK ("firstDueMonth" ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE "Installment" ADD CONSTRAINT "Installment_amounts_check" CHECK ("amount" > 0 AND "principalPart" >= 0 AND "interestPart" >= 0 AND "principalPart" + "interestPart" = "amount");
ALTER TABLE "Installment" ADD CONSTRAINT "Installment_dueMonth_check" CHECK ("dueMonth" ~ '^\d{4}-(0[1-9]|1[0-2])$');
