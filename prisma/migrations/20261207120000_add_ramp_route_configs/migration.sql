-- CreateEnum
CREATE TYPE "RampDirection" AS ENUM ('DEPOSIT', 'WITHDRAW');

-- CreateEnum
CREATE TYPE "RampAvailability" AS ENUM ('ENABLED', 'DISABLED', 'RESTRICTED');

-- CreateTable
CREATE TABLE "ramp_route_configs" (
    "id" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "direction" "RampDirection" NOT NULL,
    "provider" TEXT NOT NULL,
    "availability" "RampAvailability" NOT NULL DEFAULT 'DISABLED',
    "allowedUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "minUsd" DECIMAL(12,2) NOT NULL,
    "maxUsd" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ramp_route_configs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ramp_route_configs_country_direction_provider_key" ON "ramp_route_configs"("country", "direction", "provider");

-- Rotas iniciais. O Brasil segue ligado, como antes desta tabela. México,
-- Argentina e Colômbia nascem restritos e sem ninguém na lista: são liberados
-- pelo admin, primeiro para os testadores. Limites de US$ 10 a US$ 10.000, os
-- mesmos que o app usa hoje no Pix.
INSERT INTO "ramp_route_configs" ("id", "country", "direction", "provider", "availability", "minUsd", "maxUsd", "updatedAt") VALUES
    ('ramp_br_deposit_blindpay', 'BR', 'DEPOSIT', 'blindpay', 'ENABLED', 10.00, 10000.00, CURRENT_TIMESTAMP),
    ('ramp_br_withdraw_blindpay', 'BR', 'WITHDRAW', 'blindpay', 'ENABLED', 10.00, 10000.00, CURRENT_TIMESTAMP),
    ('ramp_mx_deposit_blindpay', 'MX', 'DEPOSIT', 'blindpay', 'RESTRICTED', 10.00, 10000.00, CURRENT_TIMESTAMP),
    ('ramp_mx_withdraw_blindpay', 'MX', 'WITHDRAW', 'blindpay', 'RESTRICTED', 10.00, 10000.00, CURRENT_TIMESTAMP),
    ('ramp_ar_deposit_blindpay', 'AR', 'DEPOSIT', 'blindpay', 'RESTRICTED', 10.00, 10000.00, CURRENT_TIMESTAMP),
    ('ramp_ar_withdraw_blindpay', 'AR', 'WITHDRAW', 'blindpay', 'RESTRICTED', 10.00, 10000.00, CURRENT_TIMESTAMP),
    ('ramp_co_deposit_blindpay', 'CO', 'DEPOSIT', 'blindpay', 'RESTRICTED', 10.00, 10000.00, CURRENT_TIMESTAMP),
    ('ramp_co_withdraw_blindpay', 'CO', 'WITHDRAW', 'blindpay', 'RESTRICTED', 10.00, 10000.00, CURRENT_TIMESTAMP);
