import { RampStatus } from '@prisma/client';

/** Estado que as rotas neutras devolvem ao app. */
export type NeutralRampStatus =
  | 'awaiting_payment'
  | 'awaiting_signature'
  | 'processing'
  | 'on_hold'
  | 'completed'
  | 'failed'
  | 'refunded';

const FINAL_STATUSES: ReadonlySet<RampStatus> = new Set([
  RampStatus.COMPLETED,
  RampStatus.FAILED,
  RampStatus.REFUNDED,
]);

export function isFinalRampStatus(status: RampStatus): boolean {
  return FINAL_STATUSES.has(status);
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
    default:
      return RampStatus.PROCESSING;
  }
}

export function toNeutralStatus(status: RampStatus): NeutralRampStatus {
  switch (status) {
    case RampStatus.AWAITING_PAYMENT:
      return 'awaiting_payment';
    case RampStatus.DELEGATION_NEEDED:
      return 'awaiting_signature';
    case RampStatus.COMPLETED:
      return 'completed';
    case RampStatus.FAILED:
      return 'failed';
    case RampStatus.REFUNDED:
      return 'refunded';
    default:
      return 'processing';
  }
}
