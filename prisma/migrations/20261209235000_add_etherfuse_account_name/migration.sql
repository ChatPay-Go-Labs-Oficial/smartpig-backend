-- Nome que vai para a Etherfuse: o do cadastro da BlindPay ou o corrigido no
-- passo extra, que vale só para a Etherfuse.

-- AlterTable
ALTER TABLE "etherfuse_accounts" ADD COLUMN     "firstName" TEXT,
ADD COLUMN     "lastName" TEXT;
