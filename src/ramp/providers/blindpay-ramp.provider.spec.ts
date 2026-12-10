import { RampStatus } from '@prisma/client';
import { BlindPayUpstreamError } from '../../blindpay/blindpay.errors';
import { RAMP_RAILS } from '../ramp-rails';
import { BlindPayRampProvider } from './blindpay-ramp.provider';

const PAYIN_QUOTE = {
  id: 'qu_payin',
  sender_amount: 20000,
  receiver_amount: 907,
  // Centavos da moeda local por dólar, como a BlindPay manda.
  commercial_quotation: 1820,
  blindpay_quotation: 1911.4,
  flat_fee: 50,
  billing_fee_amount: 0,
  partner_fee_amount: 48,
  expires_at: 1765130000000,
};

function createHarness(network: 'testnet' | 'mainnet' = 'testnet') {
  const blindpay = {
    createPayinQuote: jest.fn().mockResolvedValue(PAYIN_QUOTE),
    createPayoutQuote: jest.fn(),
    createPayinStellar: jest.fn(),
    getPayin: jest.fn(),
    getPayout: jest.fn(),
    listPayins: jest.fn().mockResolvedValue([]),
    listPayouts: jest.fn().mockResolvedValue([]),
    createAssetTrustline: jest.fn().mockResolvedValue('TRUSTLINE_XDR'),
    prepareStellarDelegation: jest.fn(),
  };
  const config = {
    get: jest.fn((key: string, fallback?: unknown) => {
      if (key === 'DEFINDEX_NETWORK') return network;
      return fallback;
    }),
  };
  const stellar = {
    hasTrustlineToCode: jest.fn().mockResolvedValue(false),
    getUsdcIssuer: jest.fn().mockReturnValue('GUSDCISSUER'),
  };
  const provider = new BlindPayRampProvider(
    blindpay as any,
    config as any,
    stellar as any,
  );
  return { provider, blindpay, stellar };
}

describe('BlindPayRampProvider', () => {
  it('cotação de depósito sai normalizada: valores, câmbio, taxas e validade', async () => {
    const { provider } = createHarness();

    const quote = await provider.quoteDeposit({
      rail: RAMP_RAILS.MX,
      walletRef: 'bw_1',
      amount: { kind: 'fiat', amount: 20000 },
    });

    expect(quote).toEqual({
      quoteRef: 'qu_payin',
      fiatMinor: 20000,
      usdCents: 907,
      commercialRate: 18.2,
      appliedRate: 19.114,
      providerFeeUsdCents: 50,
      partnerFeeUsdCents: 48,
      expiresAt: new Date(1765130000000),
    });
  });

  it('cotação de saque troca os lados: sai dólar, chega moeda local', async () => {
    const { provider, blindpay } = createHarness();
    blindpay.createPayoutQuote.mockResolvedValue({
      ...PAYIN_QUOTE,
      id: 'qu_payout',
      sender_amount: 1000,
      receiver_amount: 17900,
    });

    const quote = await provider.quoteWithdrawal({
      bankAccountRef: 'ba_1',
      usdCents: 1000,
    });

    expect(quote).toMatchObject({
      quoteRef: 'qu_payout',
      fiatMinor: 17900,
      usdCents: 1000,
    });
    expect(blindpay.createPayoutQuote).toHaveBeenCalledWith(
      expect.objectContaining({ request_amount: 1000, cover_fees: false }),
    );
  });

  it('depósito criado ainda sem pagamento fica esperando pagamento', async () => {
    const { provider, blindpay } = createHarness();
    blindpay.createPayinStellar.mockResolvedValue({
      id: 'pi_1',
      status: 'processing',
      tracking_payment: { step: 'on_hold' },
      clabe: '646180000000000000',
    });

    const deposit = await provider.createDeposit({
      rail: RAMP_RAILS.MX,
      quoteRef: 'qu_payin',
    });

    expect(deposit).toEqual({
      depositRef: 'pi_1',
      status: RampStatus.AWAITING_PAYMENT,
      instructions: { method: 'spei', clabe: '646180000000000000' },
      pixCode: null,
    });
  });

  it('depósito da cotação, achado entre os do cliente, na forma da criação', async () => {
    const { provider, blindpay } = createHarness();
    blindpay.listPayins.mockResolvedValue([
      { id: 'pi_outro', payin_quote_id: 'qu_outra' },
      { id: 'pi_1', payin_quote_id: 'qu_payin' },
    ]);
    blindpay.getPayin.mockResolvedValue({
      id: 'pi_1',
      status: 'processing',
      tracking_payment: { step: 'on_hold' },
      clabe: '646180000000000000',
    });

    const found = await provider.findDeposit({
      rail: RAMP_RAILS.MX,
      quoteRef: 'qu_payin',
      customerRef: 're_1',
    });

    expect(blindpay.listPayins).toHaveBeenCalledWith('re_1');
    expect(blindpay.getPayin).toHaveBeenCalledWith('pi_1');
    expect(found).toEqual({
      depositRef: 'pi_1',
      status: RampStatus.AWAITING_PAYMENT,
      instructions: { method: 'spei', clabe: '646180000000000000' },
      pixCode: null,
    });
  });

  it('cotação sem depósito no cliente: nada achado', async () => {
    const { provider, blindpay } = createHarness();
    blindpay.listPayins.mockResolvedValue([
      { id: 'pi_outro', payin_quote_id: 'qu_outra' },
    ]);

    await expect(
      provider.findDeposit({
        rail: RAMP_RAILS.MX,
        quoteRef: 'qu_payin',
        customerRef: 're_1',
      }),
    ).resolves.toBeNull();
    expect(blindpay.getPayin).not.toHaveBeenCalled();
  });

  it('saque da cotação, achado entre os do cliente', async () => {
    const { provider, blindpay } = createHarness();
    blindpay.listPayouts.mockResolvedValue([
      { id: 'po_outro', quote_id: 'qu_outra' },
      { id: 'po_1', quote_id: 'qu_saque' },
    ]);

    await expect(
      provider.findWithdrawalRef({ quoteRef: 'qu_saque', customerRef: 're_1' }),
    ).resolves.toBe('po_1');
    await expect(
      provider.findWithdrawalRef({ quoteRef: 'qu_nada', customerRef: 're_1' }),
    ).resolves.toBeNull();
    expect(blindpay.listPayouts).toHaveBeenCalledWith('re_1');
  });

  it('saque devolve a previsão de chegada e o estorno como estornado', async () => {
    const { provider, blindpay } = createHarness();
    blindpay.getPayout.mockResolvedValue({
      status: 'refunded',
      tracking_payment: { estimated_time_of_arrival: '30 min' },
    });

    await expect(
      provider.getWithdrawal({ withdrawalRef: 'po_1' }),
    ).resolves.toEqual({
      status: RampStatus.REFUNDED,
      estimatedArrival: '30 min',
      failureCode: 'PROVIDER_FAILED',
    });
  });

  it('saque recusado pelo banco devolve o motivo; em andamento, sem motivo', async () => {
    const { provider, blindpay } = createHarness();
    blindpay.getPayout.mockResolvedValueOnce({
      status: 'failed',
      tracking_payment: { provider_status: 'failed' },
    });
    blindpay.getPayout.mockResolvedValueOnce({ status: 'processing' });

    await expect(
      provider.getWithdrawal({ withdrawalRef: 'po_1' }),
    ).resolves.toMatchObject({
      status: RampStatus.FAILED,
      failureCode: 'BANK_TRANSFER_FAILED',
    });
    await expect(
      provider.getWithdrawal({ withdrawalRef: 'po_1' }),
    ).resolves.toMatchObject({
      status: RampStatus.PROCESSING,
      failureCode: null,
    });
  });

  it('depósito sem pagamento que falhou devolve o motivo', async () => {
    const { provider, blindpay } = createHarness();
    blindpay.getPayin.mockResolvedValue({
      status: 'failed',
      tracking_payment: { step: 'on_hold' },
    });

    await expect(
      provider.getDeposit({
        rail: { payinMethod: 'spei' } as any,
        depositRef: 'pi_1',
      }),
    ).resolves.toMatchObject({
      status: RampStatus.FAILED,
      failureCode: 'PAYMENT_NOT_RECEIVED',
    });
  });

  describe('linha de confiança', () => {
    it('não pede quando a carteira já aceita o token', async () => {
      const { provider, blindpay, stellar } = createHarness();
      stellar.hasTrustlineToCode.mockResolvedValue(true);

      await expect(provider.trustlineXdrIfMissing('GABC')).resolves.toBeNull();
      expect(blindpay.createAssetTrustline).not.toHaveBeenCalled();
    });

    it('pede quando falta', async () => {
      const { provider } = createHarness();

      await expect(provider.trustlineXdrIfMissing('GABC')).resolves.toBe(
        'TRUSTLINE_XDR',
      );
    });

    it('na rede principal confere o USDC do emissor certo', async () => {
      const { provider, stellar } = createHarness('mainnet');

      await provider.trustlineXdrIfMissing('GABC');

      expect(stellar.hasTrustlineToCode).toHaveBeenCalledWith(
        'GABC',
        'USDC',
        'GUSDCISSUER',
      );
    });
  });

  describe('translateError', () => {
    function upstream(body: Record<string, unknown>) {
      return new BlindPayUpstreamError({
        statusCode: 400,
        code: 'BLINDPAY_VALIDATION',
        message: 'erro',
        ...body,
      } as any);
    }

    it.each([
      [{ statusCode: 502, code: 'BLINDPAY_UNAVAILABLE' }],
      [{ code: 'BLINDPAY_RATE_LIMITED' }],
      [{ message: 'trades_book_failed' }],
    ])('falha passageira vira "tente de novo" (%j)', (body) => {
      const err = provider().translateError(upstream(body)) as any;
      expect(err.getStatus()).toBe(503);
      expect(err.getResponse()).toMatchObject({
        code: 'RAMP_PROVIDER_UNAVAILABLE',
      });
    });

    it('valor que não cobre a taxa vira abaixo do mínimo', () => {
      const err = provider().translateError(
        upstream({ upstreamCode: 'FEES_PARTNER_FEE_EXCEEDED' }),
      ) as any;
      expect(err.getResponse()).toMatchObject({
        code: 'RAMP_AMOUNT_BELOW_MIN',
      });
    });

    it('cotação já usada vira conflito próprio', () => {
      const err = provider().translateError(
        upstream({
          upstreamCode: 'QUOTES_ALREADY_USED',
          message: 'quote_already_used',
        }),
      ) as any;
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: 'RAMP_QUOTE_USED' });
    });

    it('recusa do provedor sai com código neutro, sem o código nem os campos dele', () => {
      const err = provider().translateError(
        upstream({
          upstreamCode: 'X_Y',
          fields: {
            request_amount: 'Number must be greater than or equal to 1',
          },
        }),
      ) as any;
      const body = err.getResponse();
      expect(body.code).toBe('RAMP_PROVIDER_REJECTED');
      expect(body.fields).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain('X_Y');
      expect(JSON.stringify(body)).not.toContain('BLINDPAY');
      expect(JSON.stringify(body)).not.toContain('request_amount');
    });

    it('erro que não é do provedor passa intacto', () => {
      const original = new Error('outro');
      expect(provider().translateError(original)).toBe(original);
    });

    function provider() {
      return createHarness().provider;
    }
  });
});
