-- Peça 1d da Tranche 2: a Etherfuse no México, pela API nova.

-- AlterTable
ALTER TABLE "onramp_transactions" ADD COLUMN "etherfuseOrderId" TEXT;

-- AlterTable
ALTER TABLE "offramp_transactions" ADD COLUMN "etherfuseOrderId" TEXT;

-- AlterTable
ALTER TABLE "ramp_route_configs" ADD COLUMN "estimatedArrivalMinutes" INTEGER;

-- CreateTable
CREATE TABLE "etherfuse_accounts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'notStarted',
    "needsWork" BOOLEAN NOT NULL DEFAULT false,
    "requirements" JSONB,
    "rejectionReason" TEXT,
    "taxId" TEXT,
    "occupationCode" TEXT,
    "occupationLabel" TEXT,
    "addressProofUrl" TEXT,
    "addressProofType" TEXT,
    "documentType" TEXT,
    "documentFrontUrl" TEXT,
    "documentBackUrl" TEXT,
    "sent" JSONB,
    "bankAccountId" TEXT,
    "bankClabe" TEXT,
    "bankAccountReady" BOOLEAN NOT NULL DEFAULT false,
    "walletAccountId" TEXT,
    "walletAddress" TEXT,
    "walletAccountReady" BOOLEAN NOT NULL DEFAULT false,
    "launchTicketHash" TEXT,
    "launchTicketExpiresAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "etherfuse_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "etherfuse_accounts_userId_key" ON "etherfuse_accounts"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "etherfuse_accounts_organizationId_key" ON "etherfuse_accounts"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "etherfuse_accounts_launchTicketHash_key" ON "etherfuse_accounts"("launchTicketHash");

-- CreateIndex
CREATE UNIQUE INDEX "onramp_transactions_etherfuseOrderId_key" ON "onramp_transactions"("etherfuseOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "offramp_transactions_etherfuseOrderId_key" ON "offramp_transactions"("etherfuseOrderId");

-- AddForeignKey
ALTER TABLE "etherfuse_accounts" ADD CONSTRAINT "etherfuse_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A Etherfuse no México, no depósito e no saque (SPEI, pesos). Nasce
-- desligada: no teste, o admin a restringe à lista de contas. Limites iguais
-- aos da BlindPay no México.
INSERT INTO "ramp_route_configs" ("id", "country", "direction", "provider", "availability", "minUsd", "maxUsd", "updatedAt") VALUES
    ('ramp_mx_deposit_etherfuse', 'MX', 'DEPOSIT', 'etherfuse', 'DISABLED', 10.00, 10000.00, CURRENT_TIMESTAMP),
    ('ramp_mx_withdraw_etherfuse', 'MX', 'WITHDRAW', 'etherfuse', 'DISABLED', 10.00, 10000.00, CURRENT_TIMESTAMP);
