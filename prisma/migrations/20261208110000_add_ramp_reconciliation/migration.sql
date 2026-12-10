-- Saque que ninguém assinou no prazo.
ALTER TYPE "RampStatus" ADD VALUE 'EXPIRED';

-- Última conferência com o provedor pela conciliação
ALTER TABLE "onramp_transactions" ADD COLUMN "reconciledAt" TIMESTAMP(3);
ALTER TABLE "offramp_transactions" ADD COLUMN "reconciledAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "onramp_transactions_status_updatedAt_idx" ON "onramp_transactions"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "offramp_transactions_status_updatedAt_idx" ON "offramp_transactions"("status", "updatedAt");
