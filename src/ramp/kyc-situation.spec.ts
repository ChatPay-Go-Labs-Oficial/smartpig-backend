import {
  kycSituationOf,
  notStartedSituation,
  type LocalKycFacts,
  type ProviderInfoRequest,
  type ProviderKycState,
} from './kyc-situation';

const CREATED = new Date('2026-12-01T10:00:00Z');

function local(extra: Partial<LocalKycFacts> = {}): LocalKycFacts {
  return {
    country: 'MX',
    provider: 'blindpay',
    createdAt: CREATED,
    lastResubmittedAt: null,
    rfiAnsweredAt: null,
    hasPayoutAccount: true,
    hasWallet: true,
    ...extra,
  };
}

const IN_REVIEW: ProviderKycState = {
  status: 'in_review',
  rejection: null,
  infoRequest: null,
};

function info(extra: Partial<ProviderInfoRequest> = {}): ProviderKycState {
  return {
    status: 'info_requested',
    rejection: null,
    infoRequest: {
      open: true,
      answered: false,
      answeredAt: null,
      createdAt: new Date('2026-12-03T10:00:00Z'),
      deadline: new Date('2026-12-30T10:00:00Z'),
      paused: true,
      ...extra,
    },
  };
}

describe('kycSituationOf (situação neutra do cadastro)', () => {
  it('sem cadastro: not_started, sem provedor', () => {
    expect(notStartedSituation('AR')).toEqual({
      country: 'AR',
      status: 'not_started',
      provider: null,
      submittedAt: null,
      canResubmit: false,
      missing: null,
      answeredAt: null,
      rejection: null,
      infoRequest: null,
    });
  });

  it('em análise, com o provedor e a data do envio', () => {
    expect(kycSituationOf(local(), IN_REVIEW)).toEqual({
      country: 'MX',
      status: 'in_review',
      provider: 'blindpay',
      submittedAt: CREATED.toISOString(),
      canResubmit: false,
      missing: null,
      answeredAt: null,
      rejection: null,
      infoRequest: null,
    });
  });

  it('a data do envio é a do último reenvio, quando houve', () => {
    const resubmitted = new Date('2026-12-05T10:00:00Z');

    const situation = kycSituationOf(
      local({ lastResubmittedAt: resubmitted }),
      IN_REVIEW,
    );

    expect(situation.submittedAt).toBe(resubmitted.toISOString());
  });

  it('sem a conta dos saques ou sem a carteira: incomplete, com o que falta', () => {
    expect(
      kycSituationOf(local({ hasPayoutAccount: false }), IN_REVIEW),
    ).toMatchObject({ status: 'incomplete', missing: ['payout_account'] });
    expect(
      kycSituationOf(local({ hasPayoutAccount: false, hasWallet: false }), {
        status: 'approved',
        rejection: null,
        infoRequest: null,
      }),
    ).toMatchObject({
      status: 'incomplete',
      missing: ['payout_account', 'wallet'],
    });
  });

  it('aprovado', () => {
    expect(
      kycSituationOf(local(), {
        status: 'approved',
        rejection: null,
        infoRequest: null,
      }),
    ).toMatchObject({ status: 'approved', canResubmit: false });
  });

  describe('recusado', () => {
    it('vem antes do envio pela metade', () => {
      const situation = kycSituationOf(local({ hasWallet: false }), {
        status: 'rejected',
        rejection: { type: 'redo' },
        infoRequest: null,
      });

      expect(situation).toMatchObject({
        status: 'rejected',
        rejection: { type: 'redo' },
        canResubmit: true,
        missing: null,
      });
    });

    it('reenviar alguns itens: pode reenviar, com o que e por quê', () => {
      const fixes = [
        {
          item: 'document' as const,
          reason: 'glare' as const,
          sides: 'both' as const,
        },
      ];

      expect(
        kycSituationOf(local(), {
          status: 'rejected',
          rejection: { type: 'fix', fixes },
          infoRequest: null,
        }),
      ).toMatchObject({
        status: 'rejected',
        canResubmit: true,
        rejection: { type: 'fix', fixes },
      });
    });

    it('sem reenvio: não pode reenviar', () => {
      expect(
        kycSituationOf(local(), {
          status: 'rejected',
          rejection: { type: 'final', reason: 'duplicate' },
          infoRequest: null,
        }),
      ).toMatchObject({ status: 'rejected', canResubmit: false });
    });

    it('sem motivo do provedor: refazer', () => {
      expect(
        kycSituationOf(local(), {
          status: 'rejected',
          rejection: null,
          infoRequest: null,
        }),
      ).toMatchObject({ rejection: { type: 'redo' }, canResubmit: true });
    });
  });

  describe('pedido de informação', () => {
    it('aberto: o prazo e se depósito e saque ficam suspensos', () => {
      expect(kycSituationOf(local(), info({ paused: false }))).toMatchObject({
        status: 'info_requested',
        infoRequest: { deadline: '2026-12-30T10:00:00.000Z', paused: false },
        answeredAt: null,
      });
    });

    it('respondido pelo provedor (outro aparelho, painel): em análise', () => {
      const at = new Date('2026-12-04T10:00:00Z');

      expect(
        kycSituationOf(
          local(),
          info({ open: false, answered: true, answeredAt: at }),
        ),
      ).toMatchObject({
        status: 'in_review',
        answeredAt: at.toISOString(),
        infoRequest: null,
      });
    });

    it('respondido pelo app, com o mesmo pedido ainda aberto: em análise', () => {
      const answered = new Date('2026-12-04T10:00:00Z');

      expect(
        kycSituationOf(local({ rfiAnsweredAt: answered }), info()),
      ).toMatchObject({
        status: 'in_review',
        answeredAt: answered.toISOString(),
      });
    });

    it('respondido pelo app e o pedido já fechado: em análise', () => {
      const answered = new Date('2026-12-04T10:00:00Z');

      expect(
        kycSituationOf(
          local({ rfiAnsweredAt: answered }),
          info({ open: false, createdAt: null }),
        ),
      ).toMatchObject({ status: 'in_review' });
    });

    it('um pedido aberto depois da resposta é outro pedido', () => {
      const answered = new Date('2026-12-02T10:00:00Z');

      expect(
        kycSituationOf(local({ rfiAnsweredAt: answered }), info()),
      ).toMatchObject({ status: 'info_requested' });
    });

    it('resposta de antes do último reenvio não vale', () => {
      const situation = kycSituationOf(
        local({
          rfiAnsweredAt: new Date('2026-12-02T10:00:00Z'),
          lastResubmittedAt: new Date('2026-12-03T09:00:00Z'),
        }),
        info({ open: false, createdAt: null }),
      );

      expect(situation.status).toBe('info_requested');
    });
  });

  it('em análise depois de responder: com a data da resposta', () => {
    const answered = new Date('2026-12-04T10:00:00Z');

    expect(
      kycSituationOf(local({ rfiAnsweredAt: answered }), IN_REVIEW),
    ).toMatchObject({
      status: 'in_review',
      answeredAt: answered.toISOString(),
    });
  });
});
