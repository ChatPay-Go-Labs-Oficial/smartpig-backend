-- Trilha das intervenções manuais: o registro das ações de administração e a
-- origem MANUAL na trilha dos depósitos e saques.

-- CreateEnum
CREATE TYPE "AdminActionOutcome" AS ENUM ('OK', 'ERROR');

-- AlterEnum
ALTER TYPE "RampEventSource" ADD VALUE 'MANUAL';

-- AlterTable
ALTER TABLE "ramp_status_events" ADD COLUMN     "adminActionId" TEXT;

-- CreateTable
CREATE TABLE "admin_actions" (
    "id" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "target" TEXT,
    "params" JSONB,
    "body" JSONB,
    "outcome" "AdminActionOutcome",
    "errorStatus" INTEGER,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "admin_actions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "admin_actions_createdAt_idx" ON "admin_actions"("createdAt");

-- CreateIndex
CREATE INDEX "admin_actions_route_createdAt_idx" ON "admin_actions"("route", "createdAt");

-- CreateIndex
CREATE INDEX "admin_actions_target_idx" ON "admin_actions"("target");

