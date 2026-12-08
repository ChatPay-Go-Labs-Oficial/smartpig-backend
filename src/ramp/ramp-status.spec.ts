import { RampStatus } from '@prisma/client';
import {
  canTransitionRamp,
  depositFailureCode,
  isFinalRampStatus,
  mapPayinStatus,
  mapPayoutStatus,
  toNeutralStatus,
  withdrawalFailureCode,
} from './ramp-status';

const {
  PENDING,
  AWAITING_PAYMENT,
  DELEGATION_NEEDED,
  PROCESSING,
  ON_HOLD,
  COMPLETED,
  FAILED,
  REFUNDED,
} = RampStatus;

describe('ramp-status', () => {
  describe('mapPayinStatus', () => {
    it.each([
      ['completed', undefined, RampStatus.COMPLETED],
      ['failed', undefined, RampStatus.FAILED],
      ['refunded', undefined, RampStatus.REFUNDED],
      ['on_hold', 'completed', RampStatus.ON_HOLD],
      // O payin nasce processing; a etapa do pagamento diz se alguém pagou.
      ['processing', 'on_hold', RampStatus.AWAITING_PAYMENT],
      ['processing', 'processing', RampStatus.AWAITING_PAYMENT],
      ['processing', 'completed', RampStatus.PROCESSING],
      ['processing', undefined, RampStatus.PROCESSING],
      ['algo_novo', undefined, RampStatus.PROCESSING],
    ])('%s com etapa %s → %s', (status, step, expected) => {
      expect(mapPayinStatus(status, step)).toBe(expected);
    });
  });

  describe('mapPayoutStatus', () => {
    it.each([
      ['completed', RampStatus.COMPLETED],
      ['failed', RampStatus.FAILED],
      ['refunded', RampStatus.REFUNDED],
      ['processing', RampStatus.PROCESSING],
      // Retido para revisão: não é mais "processando".
      ['on_hold', RampStatus.ON_HOLD],
      ['algo_novo', RampStatus.PROCESSING],
    ])('%s → %s', (status, expected) => {
      expect(mapPayoutStatus(status)).toBe(expected);
    });
  });

  it('estornado é final, como concluído e falhou', () => {
    expect(isFinalRampStatus(RampStatus.REFUNDED)).toBe(true);
    expect(isFinalRampStatus(RampStatus.COMPLETED)).toBe(true);
    expect(isFinalRampStatus(RampStatus.FAILED)).toBe(true);
    expect(isFinalRampStatus(RampStatus.PROCESSING)).toBe(false);
    expect(isFinalRampStatus(RampStatus.AWAITING_PAYMENT)).toBe(false);
  });

  it.each([
    [RampStatus.AWAITING_PAYMENT, 'awaiting_payment'],
    [RampStatus.DELEGATION_NEEDED, 'awaiting_signature'],
    [RampStatus.PROCESSING, 'processing'],
    [RampStatus.ON_HOLD, 'on_hold'],
    [RampStatus.COMPLETED, 'completed'],
    [RampStatus.FAILED, 'failed'],
    [RampStatus.REFUNDED, 'refunded'],
  ])('toNeutralStatus %s → %s', (status, expected) => {
    expect(toNeutralStatus(status)).toBe(expected);
  });

  describe('canTransitionRamp', () => {
    it.each([
      // Antes de o dinheiro andar: vai para qualquer estado.
      [AWAITING_PAYMENT, PROCESSING, true],
      [AWAITING_PAYMENT, ON_HOLD, true],
      [AWAITING_PAYMENT, COMPLETED, true],
      [AWAITING_PAYMENT, FAILED, true],
      [DELEGATION_NEEDED, PROCESSING, true],
      [PENDING, AWAITING_PAYMENT, true],
      // Em andamento: processando e retida vão e voltam; não volta ao início.
      [PROCESSING, ON_HOLD, true],
      [ON_HOLD, PROCESSING, true],
      [ON_HOLD, COMPLETED, true],
      [PROCESSING, REFUNDED, true],
      [PROCESSING, AWAITING_PAYMENT, false],
      [ON_HOLD, DELEGATION_NEEDED, false],
      // Final não muda; a falha pode virar estorno.
      [COMPLETED, PROCESSING, false],
      [COMPLETED, FAILED, false],
      [COMPLETED, REFUNDED, false],
      [FAILED, PROCESSING, false],
      [FAILED, COMPLETED, false],
      [FAILED, REFUNDED, true],
      [REFUNDED, FAILED, false],
      // Mesmo estado não é mudança.
      [PROCESSING, PROCESSING, false],
      [COMPLETED, COMPLETED, false],
    ])('%s → %s: %s', (from, to, expected) => {
      expect(canTransitionRamp(from, to)).toBe(expected);
    });
  });

  describe('motivo da falha', () => {
    it.each([
      ['on_hold', 'PAYMENT_NOT_RECEIVED'],
      ['processing', 'PAYMENT_NOT_RECEIVED'],
      ['completed', 'PROVIDER_FAILED'],
      [undefined, 'PROVIDER_FAILED'],
    ])('depósito com a etapa do pagamento %s → %s', (step, code) => {
      expect(depositFailureCode(step)).toBe(code);
    });

    it.each([
      ['failed', 'BANK_TRANSFER_FAILED'],
      [null, 'PROVIDER_FAILED'],
      [undefined, 'PROVIDER_FAILED'],
    ])('saque com o banco em %s → %s', (providerStatus, code) => {
      expect(withdrawalFailureCode(providerStatus)).toBe(code);
    });
  });
});
