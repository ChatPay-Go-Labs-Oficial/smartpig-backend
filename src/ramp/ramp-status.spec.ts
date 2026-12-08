import { RampStatus } from '@prisma/client';
import {
  isFinalRampStatus,
  mapPayinStatus,
  mapPayoutStatus,
  toNeutralStatus,
} from './ramp-status';

describe('ramp-status', () => {
  describe('mapPayinStatus', () => {
    it.each([
      ['completed', undefined, RampStatus.COMPLETED],
      ['failed', undefined, RampStatus.FAILED],
      ['refunded', undefined, RampStatus.REFUNDED],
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
      ['on_hold', RampStatus.PROCESSING],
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
    [RampStatus.COMPLETED, 'completed'],
    [RampStatus.FAILED, 'failed'],
    [RampStatus.REFUNDED, 'refunded'],
  ])('toNeutralStatus %s → %s', (status, expected) => {
    expect(toNeutralStatus(status)).toBe(expected);
  });
});
