-- AlterTable
ALTER TABLE "offramp_transactions" ADD COLUMN     "provider" TEXT NOT NULL DEFAULT 'blindpay',
ADD COLUMN     "rampQuoteId" TEXT;

-- AlterTable
ALTER TABLE "onramp_transactions" ADD COLUMN     "provider" TEXT NOT NULL DEFAULT 'blindpay',
ADD COLUMN     "rampQuoteId" TEXT;

-- CreateTable
CREATE TABLE "ramp_quotes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "direction" "RampDirection" NOT NULL,
    "provider" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "providerQuoteId" TEXT NOT NULL,
    "blockchainWalletId" TEXT,
    "bankAccountId" TEXT,
    "fiatCurrency" TEXT NOT NULL,
    "fiatAmount" DECIMAL(20,2) NOT NULL,
    "usdAmount" DECIMAL(20,2) NOT NULL,
    "commercialRate" DECIMAL(20,6) NOT NULL,
    "appliedRate" DECIMAL(20,6) NOT NULL,
    "providerFeeUsd" DECIMAL(20,2) NOT NULL,
    "partnerFeeUsd" DECIMAL(20,2) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ramp_quotes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ramp_quotes_userId_createdAt_idx" ON "ramp_quotes"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "offramp_transactions_rampQuoteId_key" ON "offramp_transactions"("rampQuoteId");

-- CreateIndex
CREATE UNIQUE INDEX "onramp_transactions_rampQuoteId_key" ON "onramp_transactions"("rampQuoteId");

-- AddForeignKey
ALTER TABLE "onramp_transactions" ADD CONSTRAINT "onramp_transactions_rampQuoteId_fkey" FOREIGN KEY ("rampQuoteId") REFERENCES "ramp_quotes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "offramp_transactions" ADD CONSTRAINT "offramp_transactions_rampQuoteId_fkey" FOREIGN KEY ("rampQuoteId") REFERENCES "ramp_quotes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ramp_quotes" ADD CONSTRAINT "ramp_quotes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

