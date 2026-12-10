-- Avisos novos do cadastro: itens para reenviar, pedido de informação e lembrete do prazo.
ALTER TYPE "NotificationType" ADD VALUE 'KYC_ACTION_REQUIRED';
ALTER TYPE "NotificationType" ADD VALUE 'KYC_INFO_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE 'KYC_INFO_REMINDER';

-- Prazo do pedido de informação aberto, para o lembrete.
ALTER TABLE "blindpay_receivers" ADD COLUMN "rfiExpiresAt" TIMESTAMP(3);

-- Idioma do app no aparelho, para o texto do push.
ALTER TABLE "push_devices" ADD COLUMN "language" TEXT;
