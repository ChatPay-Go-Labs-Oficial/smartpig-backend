import { RampStatus } from '@prisma/client';

/** Estado que as rotas neutras devolvem ao app. */
export type NeutralRampStatus =
  | 'awaiting_payment'
  | 'awaiting_signature'
  | 'processing'
  | 'on_hold'
  | 'completed'
  | 'failed'
  | 'refunded'
  | 'expired';

const FINAL_STATUSES: ReadonlySet<RampStatus> = new Set([
  RampStatus.COMPLETED,
  RampStatus.FAILED,
  RampStatus.REFUNDED,
  RampStatus.EXPIRED,
]);

export function isFinalRampStatus(status: RampStatus): boolean {
  return FINAL_STATUSES.has(status);
}

/** Falhou ou foi estornada: é quando o motivo é gravado. */
export function isFailedRampStatus(status: RampStatus): boolean {
  return status === RampStatus.FAILED || status === RampStatus.REFUNDED;
}

/**
 * Ordem dos estados: antes de o dinheiro andar, em andamento, final. Um aviso
 * atrasado ou fora de ordem não pode levar a transação para trás.
 */
const STAGE: Record<RampStatus, number> = {
  [RampStatus.PENDING]: 0,
  [RampStatus.AWAITING_PAYMENT]: 0,
  [RampStatus.DELEGATION_NEEDED]: 0,
  [RampStatus.PROCESSING]: 1,
  [RampStatus.ON_HOLD]: 1,
  [RampStatus.COMPLETED]: 2,
  [RampStatus.FAILED]: 2,
  [RampStatus.REFUNDED]: 2,
  [RampStatus.EXPIRED]: 2,
};

/**
 * Se a transação pode ir de `from` para `to`. Estado final não muda, com
 * exceções em que o provedor mostra que o dinheiro andou depois:
 * - a falha vira estorno, quando o dinheiro volta depois dela;
 * - a falha vira concluída: na Argentina, a BlindPay reabre o depósito que
 *   falhou por falta de pagamento se a transferência chega depois;
 * - o expirado segue o provedor, se a assinatura chegou junto com o prazo.
 * Em andamento, "processando" e "retida" vão e voltam.
 */
export function canTransitionRamp(from: RampStatus, to: RampStatus): boolean {
  if (from === to) return false;
  if (from === RampStatus.EXPIRED) return STAGE[to] >= 1;
  if (from === RampStatus.FAILED) {
    return to === RampStatus.REFUNDED || to === RampStatus.COMPLETED;
  }
  if (isFinalRampStatus(from)) return false;
  // Só expira o que ainda não andou.
  if (to === RampStatus.EXPIRED) return STAGE[from] === 0;
  return STAGE[to] >= STAGE[from];
}

/**
 * Motivo da falha ou do estorno, em código nosso. O provedor não manda o
 * motivo em texto; dá para saber em que etapa parou.
 */
export type RampFailureCode =
  | 'PAYMENT_NOT_RECEIVED'
  | 'BANK_TRANSFER_FAILED'
  | 'PROVIDER_FAILED';

/** Depósito: sem a etapa do pagamento concluída, o dinheiro não chegou. */
export function depositFailureCode(
  paymentStep?: string | null,
): RampFailureCode {
  return paymentStep && paymentStep !== 'completed'
    ? 'PAYMENT_NOT_RECEIVED'
    : 'PROVIDER_FAILED';
}

/** Saque: o banco recusou a transferência (`tracking_payment.provider_status`). */
export function withdrawalFailureCode(
  paymentProviderStatus?: string | null,
): RampFailureCode {
  return paymentProviderStatus === 'failed'
    ? 'BANK_TRANSFER_FAILED'
    : 'PROVIDER_FAILED';
}

/**
 * Estado do depósito a partir do payin da BlindPay.
 *
 * O payin nasce `processing`; quem diz se o dinheiro chegou é a etapa do
 * pagamento (`tracking_payment.step`), que fica `on_hold` até a pessoa pagar.
 * Sem essa etapa, "processando" continua valendo, como antes.
 */
export function mapPayinStatus(
  status: string,
  paymentStep?: string | null,
): RampStatus {
  switch (status) {
    case 'completed':
      return RampStatus.COMPLETED;
    case 'failed':
      return RampStatus.FAILED;
    case 'refunded':
      return RampStatus.REFUNDED;
    case 'on_hold':
      return RampStatus.ON_HOLD;
    case 'processing':
      return paymentStep && paymentStep !== 'completed'
        ? RampStatus.AWAITING_PAYMENT
        : RampStatus.PROCESSING;
    default:
      return RampStatus.PROCESSING;
  }
}

/** Estado do saque a partir do payout da BlindPay. */
export function mapPayoutStatus(status: string): RampStatus {
  switch (status) {
    case 'completed':
      return RampStatus.COMPLETED;
    case 'failed':
      return RampStatus.FAILED;
    // Sem este caso, o saque estornado ficava "processando" para sempre.
    case 'refunded':
      return RampStatus.REFUNDED;
    // Retido para revisão: segue em andamento, mas não é "processando".
    case 'on_hold':
      return RampStatus.ON_HOLD;
    default:
      return RampStatus.PROCESSING;
  }
}

/**
 * Estado a partir do pedido da Etherfuse (peça 1d).
 *
 * - `created`: no depósito, esperando o pagamento; no saque, o envio já saiu
 *   da carteira (só consultamos depois dele) e a Etherfuse ainda não viu.
 * - `funded`, `sourcingLiquidity` (dinheiro recebido, pagamento no dia útil
 *   seguinte) e `claimable`: processando.
 * - `canceled`: o prazo de pagamento venceu sem o dinheiro; no depósito, vira
 *   "pagamento não chegou".
 */
export function mapEtherfuseOrderStatus(
  status: string,
  direction: 'deposit' | 'withdrawal',
): { status: RampStatus; failureCode: RampFailureCode | null } {
  switch (status) {
    case 'created':
      return {
        status:
          direction === 'deposit'
            ? RampStatus.AWAITING_PAYMENT
            : RampStatus.PROCESSING,
        failureCode: null,
      };
    case 'completed':
      return { status: RampStatus.COMPLETED, failureCode: null };
    case 'failed':
      return { status: RampStatus.FAILED, failureCode: 'PROVIDER_FAILED' };
    case 'canceled':
      return {
        status: RampStatus.FAILED,
        failureCode:
          direction === 'deposit' ? 'PAYMENT_NOT_RECEIVED' : 'PROVIDER_FAILED',
      };
    case 'refunded':
      return { status: RampStatus.REFUNDED, failureCode: 'PROVIDER_FAILED' };
    default:
      return { status: RampStatus.PROCESSING, failureCode: null };
  }
}

export function toNeutralStatus(status: RampStatus): NeutralRampStatus {
  switch (status) {
    case RampStatus.AWAITING_PAYMENT:
      return 'awaiting_payment';
    case RampStatus.DELEGATION_NEEDED:
      return 'awaiting_signature';
    case RampStatus.ON_HOLD:
      return 'on_hold';
    case RampStatus.COMPLETED:
      return 'completed';
    case RampStatus.FAILED:
      return 'failed';
    case RampStatus.REFUNDED:
      return 'refunded';
    case RampStatus.EXPIRED:
      return 'expired';
    default:
      return 'processing';
  }
}

/**
 * Estado nas rotas de hoje, que o app das lojas lê. Ele não conhece
 * "expirado" e mostraria "em andamento" para sempre: lá, vira falha.
 */
export function toLegacyRampStatus(status: RampStatus): RampStatus {
  return status === RampStatus.EXPIRED ? RampStatus.FAILED : status;
}
