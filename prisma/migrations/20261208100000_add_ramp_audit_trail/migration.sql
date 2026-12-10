-- Retida (on_hold) deixa de virar "processando".
ALTER TYPE "RampStatus" ADD VALUE 'ON_HOLD';

-- CreateEnum
CREATE TYPE "RampEventSource" AS ENUM ('WEBHOOK', 'SYNC', 'APP', 'RECONCILIATION');

-- Motivo da falha ou do estorno
ALTER TABLE "onramp_transactions" ADD COLUMN "failureCode" TEXT;
ALTER TABLE "offramp_transactions" ADD COLUMN "failureCode" TEXT;

-- CreateTable
CREATE TABLE "ramp_status_events" (
    "id" TEXT NOT NULL,
    "direction" "RampDirection" NOT NULL,
    "transactionId" TEXT NOT NULL,
    "fromStatus" "RampStatus",
    "toStatus" "RampStatus" NOT NULL,
    "source" "RampEventSource" NOT NULL,
    "webhookEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ramp_status_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ramp_webhook_events" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT,
    "resourceId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "ramp_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ramp_status_events_direction_transactionId_createdAt_idx" ON "ramp_status_events"("direction", "transactionId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ramp_webhook_events_provider_eventId_key" ON "ramp_webhook_events"("provider", "eventId");
