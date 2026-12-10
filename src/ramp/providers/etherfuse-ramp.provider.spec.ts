import { HttpException } from '@nestjs/common';
import { RampStatus } from '@prisma/client';
import { EtherfuseApiError } from '../../etherfuse-api/etherfuse-api.errors';
import { getRampRail } from '../ramp-rail-validation';
import { depositState, EtherfuseRampProvider } from './etherfuse-ramp.provider';

const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = `USDC:${ISSUER}`;
const MX = getRampRail('MX');

/** 200 pesos → US$ 10,50; câmbio de referência 20 pesos por dólar. */
function depositQuote(extra: Record<string, unknown> = {}) {
  return {
    quoteId: 'ord_1',
    sourceAmount: '200',
    destinationAmount: '10.50',
    sourceAsset: 'MXN',
    destinationAsset: USDC,
    rateAfterFees: '0.0525',
    rateBeforeFees: '0.0545',
    midMarketRate: '0.05',
    feeBps: 200,
    feeAmount: '4',
    fees: [
      { type: 'transactionFee', amount: '2', asset: 'MXN', bps: 100 },
      { type: 'partnerFee', amount: '2', asset: 'MXN', bps: 100 },
    ],
    createdAt: '2026-12-08T18:00:00Z',
    expiresAt: '2026-12-08T18:02:00Z',
    ...extra,
  };
}

function order(extra: Record<string, unknown> = {}) {
  return {
    id: 'ord_1',
    organizationId: 'org_1',
    status: 'created',
    source: {
      paymentAccountId: 'ef_bank',
      amount: '200',
      asset: 'MXN',
      rail: 'spei',
    },
    destination: {
      paymentAccountId: 'ef_wallet',
      amount: '10.50',
      asset: USDC,
      rail: 'stellar',
    },
    fees: [],
    fundingInstructions: null,
    returnedDeposits: [],
    deliveryTransactionId: null,
    createdAt: '2026-12-08T18:00:00Z',
    updatedAt: '2026-12-08T18:00:00Z',
    completedAt: null,
    ...extra,
  };
}

function createProvider(config: Record<string, string> = {}) {
  const api = {
    createQuote: jest.fn(),
    createOrder: jest.fn(),
    getOrder: jest.fn(),
    supportedAssets: jest.fn().mockResolvedValue([
      { symbol: 'USDC', asset: USDC },
      { symbol: 'CETES', asset: 'CETES:GX' },
    ]),
  };
  const stellar = {
    getUsdcIssuer: jest.fn().mockReturnValue(ISSUER),
    buildUsdcPaymentXdr: jest.fn().mockResolvedValue('MONTADA'),
    memoOfXdr: jest.fn().mockReturnValue(null),
    submitFeeBumpTransaction: jest.fn().mockResolvedValue({ hash: 'hash_1' }),
  };
  const cfg = { get: jest.fn((key: string) => config[key]) };
  const provider = new EtherfuseRampProvider(
    api as any,
    stellar as any,
    cfg as any,
  );
  // Sem esperar de verdade entre as consultas.
  jest.spyOn(provider as any, 'wait').mockResolvedValue(undefined);
  return { provider, api, stellar };
}

describe('EtherfuseRampProvider', () => {
  describe('cotação de depósito', () => {
    it('em pesos: unidades inteiras, câmbio em pesos por dólar e taxas separadas', async () => {
      const { provider, api } = createProvider();
      api.createQuote.mockResolvedValue(depositQuote());

      const quote = await provider.quoteDeposit({
        rail: MX,
        walletRef: 'ef_wallet',
        bankAccountRef: 'ef_bank',
        customerRef: 'org_1',
        amount: { kind: 'fiat', amount: 20000 },
      });

      expect(api.createQuote).toHaveBeenCalledWith('org_1', {
        source: { type: 'stored', id: 'ef_bank' },
        destination: { type: 'stored', id: 'ef_wallet' },
        sourceAmount: '200.00',
        sourceAsset: 'MXN',
        destinationAsset: USDC,
      });
      expect(quote).toEqual({
        quoteRef: 'ord_1',
        fiatMinor: 20000,
        usdCents: 1050,
        commercialRate: 20,
        appliedRate: 19.047619,
        // 4 pesos de taxa = US$ 0,20; metade é do PigFi.
        providerFeeUsdCents: 10,
        partnerFeeUsdCents: 10,
        expiresAt: new Date('2026-12-08T18:02:00Z'),
      });
    });

    it('em dólar: lê o câmbio numa cotação de teste e cobre o alvo em pesos inteiros', async () => {
      const { provider, api } = createProvider();
      api.createQuote
        // 100 pesos de teste → US$ 5,25.
        .mockResolvedValueOnce(
          depositQuote({ sourceAmount: '100', destinationAmount: '5.25' }),
        )
        // 191 pesos → US$ 9,99: ainda falta.
        .mockResolvedValueOnce(
          depositQuote({ sourceAmount: '191', destinationAmount: '9.99' }),
        )
        .mockResolvedValueOnce(
          depositQuote({ sourceAmount: '192', destinationAmount: '10.04' }),
        );

      const quote = await provider.quoteDeposit({
        rail: MX,
        walletRef: 'ef_wallet',
        bankAccountRef: 'ef_bank',
        customerRef: 'org_1',
        amount: { kind: 'usd', amount: 1000 },
      });

      const amounts = api.createQuote.mock.calls.map((c) => c[1].sourceAmount);
      expect(amounts).toEqual(['100', '191', '192']);
      expect(quote).toMatchObject({ fiatMinor: 19200, usdCents: 1004 });
    });

    it('com a taxa do PigFi configurada, manda o valor à Etherfuse', async () => {
      const { provider, api } = createProvider({
        ETHERFUSE_PARTNER_FEE_BPS: '50',
      });
      api.createQuote.mockResolvedValue(depositQuote());

      await provider.quoteDeposit({
        rail: MX,
        walletRef: 'ef_wallet',
        bankAccountRef: 'ef_bank',
        customerRef: 'org_1',
        amount: { kind: 'fiat', amount: 20000 },
      });

      expect(api.createQuote.mock.calls[0][1].partnerFeeBpsOverride).toBe(50);
    });

    it('dólar digital da Etherfuse diferente do das carteiras: indisponível', async () => {
      const { provider, api } = createProvider();
      api.supportedAssets.mockResolvedValue([
        { symbol: 'USDC', asset: 'USDC:GOUTRO' },
      ]);

      await expect(
        provider.quoteDeposit({
          rail: MX,
          walletRef: 'ef_wallet',
          bankAccountRef: 'ef_bank',
          customerRef: 'org_1',
          amount: { kind: 'fiat', amount: 20000 },
        }),
      ).rejects.toMatchObject({
        response: { code: 'RAMP_PROVIDER_UNAVAILABLE' },
      });
      expect(api.createQuote).not.toHaveBeenCalled();
    });
  });

  it('cotação de saque: dólares que saem, pesos que chegam', async () => {
    const { provider, api } = createProvider();
    api.createQuote.mockResolvedValue({
      ...depositQuote(),
      quoteId: 'ord_2',
      sourceAmount: '20.00',
      destinationAmount: '349.00',
      sourceAsset: USDC,
      destinationAsset: 'MXN',
      midMarketRate: '18',
      feeAmount: '0.30',
      fees: [
        { type: 'transactionFee', amount: '0.20', asset: USDC, bps: 100 },
        { type: 'partnerFee', amount: '0.10', asset: USDC, bps: 50 },
      ],
    });

    const quote = await provider.quoteWithdrawal({
      bankAccountRef: 'ef_bank',
      usdCents: 2000,
      walletRef: 'ef_wallet',
      customerRef: 'org_1',
    });

    expect(api.createQuote.mock.calls[0][1]).toMatchObject({
      source: { type: 'stored', id: 'ef_wallet' },
      destination: { type: 'stored', id: 'ef_bank' },
      sourceAmount: '20.00',
      sourceAsset: USDC,
      destinationAsset: 'MXN',
    });
    expect(quote).toMatchObject({
      quoteRef: 'ord_2',
      usdCents: 2000,
      fiatMinor: 34900,
      commercialRate: 18,
      appliedRate: 17.45,
      providerFeeUsdCents: 20,
      partnerFeeUsdCents: 10,
    });
  });

  it('depósito espera as instruções do SPEI e devolve o que a pessoa precisa', async () => {
    const { provider, api } = createProvider();
    api.createOrder.mockResolvedValue(order());
    api.getOrder.mockResolvedValue(
      order({
        fundingInstructions: {
          rail: 'spei',
          fundingDeadline: '2026-12-08T18:25:00Z',
          reference: 'REF1',
          destination: {
            clabe: '012180001234567897',
            bankName: 'BBVA',
            recipientName: 'Etherfuse',
            expiresAt: null,
          },
        },
      }),
    );

    const deposit = await provider.createDeposit({
      rail: MX,
      quoteRef: 'ord_1',
      customerRef: 'org_1',
    });

    expect(api.createOrder).toHaveBeenCalledWith('org_1', 'ord_1');
    expect(deposit).toEqual({
      depositRef: 'ord_1',
      pixCode: null,
      status: RampStatus.AWAITING_PAYMENT,
      failureCode: null,
      instructions: {
        method: 'spei',
        clabe: '012180001234567897',
        reference: 'REF1',
        bankName: 'BBVA',
        recipientName: 'Etherfuse',
        amount: '200.00',
        deadline: '2026-12-08T18:25:00Z',
      },
    });
  });

  describe('saque', () => {
    it('monta o envio para o endereço e o memo do pedido', async () => {
      const { provider, api, stellar } = createProvider();
      api.createOrder.mockResolvedValue(
        order({
          source: {
            paymentAccountId: 'ef_wallet',
            amount: '20.00',
            asset: USDC,
            rail: 'stellar',
          },
          fundingInstructions: {
            rail: 'stellar',
            fundingDeadline: '2026-12-08T18:25:00Z',
            destination: {
              address: 'GETHERFUSE',
              memo: 'M123',
              expiresAt: null,
            },
          },
        }),
      );

      const signing = await provider.prepareWithdrawal({
        quoteRef: 'ord_1',
        senderAddress: 'GWALLET',
        customerRef: 'org_1',
      });

      expect(stellar.buildUsdcPaymentXdr).toHaveBeenCalledWith({
        userAddress: 'GWALLET',
        destination: 'GETHERFUSE',
        amount: '20.00',
        memo: 'M123',
      });
      expect(signing).toEqual({ delegationXdr: 'MONTADA', trustlineXdr: null });
    });

    it('com a transação pronta da Etherfuse, usa o memo dela', async () => {
      const { provider, api, stellar } = createProvider();
      const memo = { type: 'hash' };
      stellar.memoOfXdr.mockReturnValue(memo);
      api.createOrder.mockResolvedValue(
        order({
          fundingInstructions: {
            rail: 'stellar',
            fundingDeadline: '2026-12-08T18:25:00Z',
            destination: {
              address: 'GETHERFUSE',
              preparedTransaction: {
                transaction: 'PRONTA',
                refreshAfter: null,
              },
              expiresAt: null,
            },
          },
        }),
      );

      await provider.prepareWithdrawal({
        quoteRef: 'ord_1',
        senderAddress: 'GWALLET',
        customerRef: 'org_1',
      });

      expect(stellar.memoOfXdr).toHaveBeenCalledWith('PRONTA');
      expect(stellar.buildUsdcPaymentXdr.mock.calls[0][0].memo).toBe(memo);
    });

    it('sem o endereço depois das tentativas: indisponível, sem montar nada', async () => {
      const { provider, api, stellar } = createProvider();
      api.createOrder.mockResolvedValue(order());
      api.getOrder.mockResolvedValue(order());

      await expect(
        provider.prepareWithdrawal({
          quoteRef: 'ord_1',
          senderAddress: 'GWALLET',
          customerRef: 'org_1',
        }),
      ).rejects.toMatchObject({
        response: { code: 'RAMP_PROVIDER_UNAVAILABLE' },
      });
      expect(stellar.buildUsdcPaymentXdr).not.toHaveBeenCalled();
    });

    it('envio: confere a assinada contra a montada, com a taxa da tesouraria', async () => {
      const { provider, stellar } = createProvider();

      const sent = await provider.submitWithdrawal({
        quoteRef: 'ord_1',
        senderAddress: 'GWALLET',
        signedXdr: 'ASSINADA',
        expectedXdr: 'MONTADA',
      });

      expect(stellar.submitFeeBumpTransaction).toHaveBeenCalledWith(
        'ASSINADA',
        'MONTADA',
      );
      expect(sent).toEqual({ withdrawalRef: 'ord_1', txHash: 'hash_1' });
    });

    it('envio sem a transação montada não sai', async () => {
      const { provider, stellar } = createProvider();

      await expect(
        provider.submitWithdrawal({
          quoteRef: 'ord_1',
          senderAddress: 'GWALLET',
          signedXdr: 'ASSINADA',
        }),
      ).rejects.toThrow();
      expect(stellar.submitFeeBumpTransaction).not.toHaveBeenCalled();
    });
  });

  describe('erros', () => {
    const translate = (err: unknown) => {
      const { provider } = createProvider();
      const out = provider.translateError(err) as HttpException;
      return {
        status: out.getStatus(),
        code: (out.getResponse() as { code: string }).code,
      };
    };

    it.each([
      [
        new EtherfuseApiError(0, 'network', 'x'),
        503,
        'RAMP_PROVIDER_UNAVAILABLE',
      ],
      [
        new EtherfuseApiError(500, 'unknown', 'x'),
        503,
        'RAMP_PROVIDER_UNAVAILABLE',
      ],
      [
        new EtherfuseApiError(401, 'unauthorized', 'x'),
        503,
        'RAMP_PROVIDER_UNAVAILABLE',
      ],
      [
        new EtherfuseApiError(400, 'amount-out-of-range', 'x', {
          minimumSourceAmount: '50',
        }),
        400,
        'RAMP_AMOUNT_BELOW_MIN',
      ],
      [
        new EtherfuseApiError(
          400,
          'amount-out-of-range',
          'Amount is below the minimum',
        ),
        400,
        'RAMP_AMOUNT_BELOW_MIN',
      ],
      [
        new EtherfuseApiError(400, 'amount-out-of-range', 'too large'),
        400,
        'RAMP_AMOUNT_ABOVE_MAX',
      ],
      [
        new EtherfuseApiError(400, 'sandbox-limit-exceeded', 'x'),
        400,
        'RAMP_AMOUNT_ABOVE_MAX',
      ],
      [
        new EtherfuseApiError(400, 'volume-limit-exceeded', 'x'),
        400,
        'RAMP_AMOUNT_ABOVE_MAX',
      ],
      [
        new EtherfuseApiError(409, 'quote-expired', 'x'),
        409,
        'RAMP_QUOTE_EXPIRED',
      ],
      [
        new EtherfuseApiError(409, 'organization-not-approved', 'x'),
        403,
        'RAMP_KYC_REQUIRED',
      ],
      [
        new EtherfuseApiError(400, 'validation-error', 'x'),
        400,
        'RAMP_PROVIDER_REJECTED',
      ],
    ])('%s → %i %s', (err, status, code) => {
      expect(translate(err)).toEqual({ status, code });
    });

    it('erro que não é da Etherfuse passa como está', () => {
      const { provider } = createProvider();
      const err = new Error('outro');
      expect(provider.translateError(err)).toBe(err);
    });
  });

  describe('saldo a resgatar', () => {
    const order = (status: string) =>
      ({
        id: 'ord_1',
        status,
        source: { amount: '199', asset: 'MXN' },
        fundingInstructions: null,
      }) as never;

    it('depósito entregue como saldo a resgatar segue processando, marcado', () => {
      expect(depositState(order('claimable'))).toMatchObject({
        status: RampStatus.PROCESSING,
        awaitingClaim: true,
      });
    });

    it('os outros estados não marcam', () => {
      expect(depositState(order('funded'))).not.toHaveProperty('awaitingClaim');
      expect(depositState(order('completed'))).not.toHaveProperty(
        'awaitingClaim',
      );
    });
  });
});
