-- Peça 1c da Tranche 2: um cadastro por país. O índice único passa de conta
-- para conta e país; nada do que existe muda (hoje cada conta tem um só).

-- DropIndex
DROP INDEX "blindpay_receivers_userId_key";

-- AlterTable
ALTER TABLE "blindpay_receivers" ADD COLUMN     "rfiAnsweredAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "blindpay_receivers_userId_country_key" ON "blindpay_receivers"("userId", "country");
