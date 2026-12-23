import * as walletCompliance from '../blindpay/wallet-compliance';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Prisma,
  RampDirection,
  RampEventSource,
  RampStatus,
} from '@prisma/client';
import { RampOrdersService, toMinor } from './ramp-orders.service';
import { StellarSubmissionUncertainError } from '../wallets/stellar.service';

const D = (v: number | string) => new Prisma.Decimal(v);

const ROUTE = {
  id: 'cfg',
  country: 'MX',
  direction: RampDirection.DEPOSIT,
  provider: 'blindpay',
  availability: 'ENABLED',
  allowedUserIds: [],
  minUsd: D(10),
  maxUsd: D(10000),
  createdAt: new Date(),
  updatedAt: new Date(),
};

function receiver(country: string, extra: Record<string, unknown> = {}) {
  return {
    id: 'r1',
    userId: 'u1',
    country,
    kycStatus: 'APPROVED',
    name: 'Ana Pérez',
    taxId: '20123456786',
    blindpayReceiverId: 'bp_r1',
    blockchainWallets: [
      { id: 'w1', blindpayWalletId: 'bw_1', address: 'GWALLET' },
    ],
    ...extra,
  };
}

const PROVIDER_QUOTE = {
  quoteRef: 'qu_provedor',
  fiatMinor: 20000,
  usdCents: 1050,
  commercialRate: 18.2,
  appliedRate: 19.047619,
  providerFeeUsdCents: 50,
  partnerFeeUsdCents: 52,
  expiresAt: new Date(Date.now() + 5 * 60_000),
};

/** Cadastro da Etherfuse aprovado, com a carteira e a CLABE registradas. */
const EF_ACCOUNT = {
  id: 'efa_1',
  userId: 'u1',
  organizationId: 'org_1',
  status: 'approved',
  walletAccountId: 'ef_wallet',
  walletAddress: 'GWALLET',
  walletAccountReady: true,
  bankAccountId: 'ef_bank',
  bankClabe: '646180157000000004',
  bankAccountReady: true,
};

function storedQuote(extra: Record<string, unknown> = {}) {
  return {
    id: 'rq_1',
    userId: 'u1',
    direction: RampDirection.DEPOSIT,
    provider: 'blindpay',
    country: 'MX',
    providerQuoteId: 'qu_provedor',
    blockchainWalletId: 'w1',
    bankAccountId: null,
    fiatCurrency: 'MXN',
    fiatAmount: D(20000),
    usdAmount: D(1050),
    commercialRate: D('18.2'),
    appliedRate: D('19.047619'),
    providerFeeUsd: D(50),
    partnerFeeUsd: D(52),
    expiresAt: new Date(Date.now() + 5 * 60_000),
    createdAt: new Date(),
    ...extra,
  };
}

function createHarness() {
  const prisma = {
    blindPayReceiver: { findUnique: jest.fn() },
    blindPayBankAccount: { findFirst: jest.fn() },
    user: { findUnique: jest.fn() },
    walletAccount: { findFirst: jest.fn() },
    rampQuote: {
      create: jest.fn(({ data }) =>
        Promise.resolve(
          storedQuote({
            ...data,
            fiatAmount: D(data.fiatAmount),
            usdAmount: D(data.usdAmount),
            commercialRate: D(data.commercialRate),
            appliedRate: D(data.appliedRate),
            providerFeeUsd: D(data.providerFeeUsd),
            partnerFeeUsd: D(data.partnerFeeUsd),
          }),
        ),
      ),
      findFirst: jest.fn(),
    },
    onrampTransaction: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn(),
      update: jest.fn(),
      create: jest.fn(({ data }) =>
        Promise.resolve({
          id: 'dep_1',
          createdAt: new Date(),
          completedAt: null,
          ...data,
          amountBrl: D(data.amountBrl),
          amountUsdc: D(data.amountUsdc),
        }),
      ),
    },
    offrampTransaction: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn(({ data }) =>
        Promise.resolve({
          id: 'saq_1',
          createdAt: new Date(),
          completedAt: null,
          blindpayPayoutId: null,
          ...data,
        }),
      ),
    },
  };
  // A criação grava a primeira linha da trilha na mesma transação.
  (prisma as any).$transaction = jest.fn((cb: (tx: unknown) => unknown) =>
    cb(prisma),
  );
  const transitions = {
    recordCreated: jest.fn().mockResolvedValue({}),
    deposit: jest.fn((txn, change) =>
      Promise.resolve({ ...txn, status: change.status }),
    ),
    withdrawal: jest.fn((txn, change, extra = {}) =>
      Promise.resolve({ ...txn, status: change.status, ...extra }),
    ),
  };
  const capabilities = {
    assertAvailable: jest.fn().mockResolvedValue(ROUTE),
  };
  const ramp = {
    syncOnrampFromBlindPay: jest.fn(),
    syncOfframpFromBlindPay: jest.fn(),
    submitOfframp: jest.fn(),
    refreshOfframpDelegation: jest.fn(),
  };
  const blindpay = {
    getReceiver: jest.fn(),
    assertWalletDeclaration: jest.fn(),
  };
  const provider = {
    id: 'blindpay',
    network: 'stellar_testnet',
    quoteDeposit: jest.fn().mockResolvedValue(PROVIDER_QUOTE),
    createDeposit: jest.fn(),
    quoteWithdrawal: jest.fn(),
    prepareWithdrawal: jest.fn(),
    getDeposit: jest.fn(),
    getWithdrawal: jest.fn(),
    trustlineXdrIfMissing: jest.fn(),
    findDeposit: jest.fn().mockResolvedValue(null),
    findWithdrawalRef: jest.fn().mockResolvedValue(null),
    translateError: jest.fn((err: unknown) => err),
  };
  const etherfuse = {
    id: 'etherfuse',
    quoteDeposit: jest.fn().mockResolvedValue(PROVIDER_QUOTE),
    createDeposit: jest.fn(),
    quoteWithdrawal: jest.fn(),
    prepareWithdrawal: jest.fn(),
    submitWithdrawal: jest.fn(),
    getDeposit: jest.fn(),
    getWithdrawal: jest.fn(),
    translateError: jest.fn((err: unknown) => err),
  };
  const etherfuseKyc = {
    readyAccount: jest.fn().mockResolvedValue(EF_ACCOUNT),
    findAccount: jest.fn().mockResolvedValue(EF_ACCOUNT),
  };
  const trustlines = {
    ensureTrustline: jest.fn().mockResolvedValue({
      required: false,
      assetId: 'USDC:GISSUER',
      unsignedXdr: null,
      expiresAt: null,
    }),
  };
  // Na rede: o hash da transação do usuário, se ela entrou e o prazo dela.
  const stellar = {
    transactionHash: jest.fn(() => 'hash_interno'),
    transactionOutcome: jest.fn().mockResolvedValue(null),
    transactionExpired: jest.fn().mockReturnValue(false),
  };
  const service = new RampOrdersService(
    prisma as any,
    capabilities as any,
    ramp as any,
    blindpay as any,
    provider as any,
    etherfuse as any,
    etherfuseKyc as any,
    transitions as any,
    trustlines as any,
    stellar as any,
  );
  return {
    service,
    prisma,
    capabilities,
    ramp,
    blindpay,
    provider,
    etherfuse,
    etherfuseKyc,
    transitions,
    trustlines,
    stellar,
  };
}

async function bodyOf(promise: Promise<unknown>) {
  const err = await promise.then(
    () => {
      throw new Error('esperava erro');
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpException);
  return {
    status: (err as HttpException).getStatus(),
    body: (err as HttpException).getResponse() as Record<string, unknown>,
  };
}

describe('RampOrdersService', () => {
  beforeEach(() =>
    jest
      .spyOn(walletCompliance, 'requiresWalletDeclaration')
      .mockReturnValue(false),
  );
  afterEach(() => jest.restoreAllMocks());
  it.each([
    ['200', 20000],
    ['200.5', 20050],
    ['200.05', 20005],
    ['0.99', 99],
  ])('toMinor %s → %s', (value, minor) => {
    expect(toMinor(value)).toBe(minor);
  });

  describe('Pix declarations after cutoff', () => {
    it('rejects deposit quote before calling provider', async () => {
      jest
        .mocked(walletCompliance.requiresWalletDeclaration)
        .mockReturnValue(true);
      const { service, prisma, provider, blindpay } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('BR'));
      blindpay.assertWalletDeclaration.mockRejectedValueOnce(
        walletCompliance.declarationRequired(),
      );
      const { status, body } = await bodyOf(
        service.quoteDeposit('u1', { country: 'BR', amount: '200' }),
      );
      expect(status).toBe(409);
      expect(body.code).toBe('BLINDPAY_WALLET_DECLARATION_REQUIRED');
      expect(provider.quoteDeposit).not.toHaveBeenCalled();
    });
    it('rejects an existing withdrawal quote before provider preparation', async () => {
      jest
        .mocked(walletCompliance.requiresWalletDeclaration)
        .mockReturnValue(true);
      const { service, prisma, provider, blindpay } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(
        storedQuote({
          country: 'BR',
          fiatCurrency: 'BRL',
          direction: RampDirection.WITHDRAW,
          bankAccountId: 'ba1',
          blockchainWalletId: null,
        }),
      );
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('BR'));
      prisma.blindPayBankAccount.findFirst.mockResolvedValue({
        id: 'ba1',
        type: 'pix',
        blindpayBankAccountId: 'bp_ba1',
      });
      blindpay.assertWalletDeclaration.mockRejectedValueOnce(
        walletCompliance.declarationRequired(),
      );
      const { status, body } = await bodyOf(
        service.createWithdrawal('u1', 'rq_1'),
      );
      expect(status).toBe(409);
      expect(body.code).toBe('BLINDPAY_WALLET_DECLARATION_REQUIRED');
      expect(provider.prepareWithdrawal).not.toHaveBeenCalled();
    });
  });

  describe('cotação de depósito', () => {
    it('sem cadastro aprovado, recusa antes de cotar', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(
        receiver('MX', { kycStatus: 'PENDING' }),
      );

      const { status, body } = await bodyOf(
        service.quoteDeposit('u1', { country: 'MX', amount: '200' }),
      );

      expect(status).toBe(403);
      expect(body.code).toBe('RAMP_KYC_REQUIRED');
      expect(provider.quoteDeposit).not.toHaveBeenCalled();
    });

    it('guarda a cotação e responde em unidades inteiras, sem id do provedor', async () => {
      const { service, prisma, provider, capabilities } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));

      const quote = await service.quoteDeposit('u1', {
        country: 'MX',
        amount: '200',
      });

      // Um cadastro por país: vale o do país do pedido.
      expect(prisma.blindPayReceiver.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId_country: { userId: 'u1', country: 'MX' } },
        }),
      );
      expect(capabilities.assertAvailable).toHaveBeenCalledWith(
        'u1',
        'MX',
        RampDirection.DEPOSIT,
        'blindpay',
      );
      expect(provider.quoteDeposit).toHaveBeenCalledWith({
        rail: expect.objectContaining({ country: 'MX' }),
        walletRef: 'bw_1',
        amount: { kind: 'fiat', amount: 20000 },
        payerRules: undefined,
      });
      expect(prisma.rampQuote.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'u1',
          providerQuoteId: 'qu_provedor',
          fiatAmount: 20000,
          usdAmount: 1050,
        }),
      });
      expect(quote).toMatchObject({
        id: 'rq_1',
        direction: 'deposit',
        country: 'MX',
        method: 'spei',
        fiatCurrency: 'MXN',
        fiatAmount: '200.00',
        usdAmount: '10.50',
        exchangeRate: { commercial: '18.2', applied: '19.047619' },
        fees: { providerUsd: '0.50', pigfiUsd: '0.52' },
        // (US$ 10 líquidos + US$ 0,50 do provedor) × 19,047619, em peso inteiro.
        limits: {
          minUsd: '10.00',
          maxUsd: '10000.00',
          minFiat: '200.00',
          maxFiat: '190485.00',
        },
      });
      expect(JSON.stringify(quote)).not.toContain('qu_provedor');
      expect(JSON.stringify(quote)).not.toContain('bw_1');
    });

    it('valor em dólar vira alvo líquido em centavos', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));

      await service.quoteDeposit('u1', { country: 'MX', amountUsd: '10.50' });

      expect(provider.quoteDeposit).toHaveBeenCalledWith(
        expect.objectContaining({ amount: { kind: 'usd', amount: 1050 } }),
      );
    });

    it('valor zero não vai ao provedor', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));

      const { body } = await bodyOf(
        service.quoteDeposit('u1', { country: 'MX', amount: '0.00' }),
      );

      expect(body).toMatchObject({
        code: 'AMOUNT_REQUIRED',
        fields: { amount: expect.any(String) },
      });
      expect(provider.quoteDeposit).not.toHaveBeenCalled();
    });

    it('recusa os dois valores juntos', async () => {
      const { service, prisma } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));

      const { body } = await bodyOf(
        service.quoteDeposit('u1', {
          country: 'MX',
          amount: '200',
          amountUsd: '10',
        }),
      );

      expect(body.code).toBe('AMOUNT_AMBIGUOUS');
    });

    it('abaixo do mínimo da rota não guarda a cotação', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      provider.quoteDeposit.mockResolvedValue({
        ...PROVIDER_QUOTE,
        usdCents: 907,
      });

      const { body } = await bodyOf(
        service.quoteDeposit('u1', { country: 'MX', amount: '200' }),
      );

      expect(body).toMatchObject({
        code: 'RAMP_AMOUNT_BELOW_MIN',
        details: { minUsd: '10.00', maxUsd: '10000.00' },
      });
      expect(prisma.rampQuote.create).not.toHaveBeenCalled();
    });

    it('Argentina: o pagador é o CUIT do próprio cadastro', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('AR'));

      await service.quoteDeposit('u1', { country: 'AR', amount: '15000' });

      expect(provider.quoteDeposit).toHaveBeenCalledWith(
        expect.objectContaining({
          payerRules: { transfers_allowed_tax_id: '20-12345678-6' },
        }),
      );
    });

    it('Colômbia: nome, documento e e-mail do cadastro; telefone e banco do app', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(
        receiver('CO', { taxId: '1234567890', name: 'Andrés Rojas' }),
      );
      prisma.user.findUnique.mockResolvedValue({ email: 'andres@example.com' });

      await service.quoteDeposit('u1', {
        country: 'CO',
        amount: '50000',
        payerPhone: '+573001234567',
        payerBankCode: '1007',
      });

      expect(provider.quoteDeposit).toHaveBeenCalledWith(
        expect.objectContaining({
          payerRules: {
            pse_full_name: 'Andrés Rojas',
            pse_document_type: 'CC',
            pse_document_number: '1234567890',
            pse_email: 'andres@example.com',
            pse_phone: '+573001234567',
            pse_bank_code: '1007',
          },
        }),
      );
    });

    it('Colômbia sem telefone aponta o campo da rota nova', async () => {
      const { service, prisma } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(
        receiver('CO', { taxId: '1234567890' }),
      );
      prisma.user.findUnique.mockResolvedValue({ email: 'andres@example.com' });

      const { body } = await bodyOf(
        service.quoteDeposit('u1', {
          country: 'CO',
          amount: '50000',
          payerBankCode: '1007',
        }),
      );

      expect(body.code).toBe('PAYER_RULES_INVALID');
      expect(body.fields).toHaveProperty('payerPhone');
    });

    it('México recusa dados de pagador', async () => {
      const { service, prisma } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));

      const { body } = await bodyOf(
        service.quoteDeposit('u1', {
          country: 'MX',
          amount: '200',
          payerPhone: '+52',
        }),
      );

      expect(body.code).toBe('PAYER_RULES_MISMATCH');
    });

    it('falha do provedor sai traduzida', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      const original = new Error('upstream');
      const translated = new ServiceUnavailableException({
        code: 'RAMP_PROVIDER_UNAVAILABLE',
      });
      provider.quoteDeposit.mockRejectedValue(original);
      provider.translateError.mockReturnValue(translated);

      await expect(
        service.quoteDeposit('u1', { country: 'MX', amount: '200' }),
      ).rejects.toBe(translated);
      expect(provider.translateError).toHaveBeenCalledWith(original);
    });
  });

  describe('criação do depósito', () => {
    it('cotação de outra conta ou inexistente → não encontrada', async () => {
      const { service, prisma } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(null);

      const { status, body } = await bodyOf(
        service.createDeposit('u1', 'rq_x'),
      );

      expect(status).toBe(404);
      expect(body.code).toBe('RAMP_QUOTE_NOT_FOUND');
      expect(prisma.rampQuote.findFirst).toHaveBeenCalledWith({
        where: { id: 'rq_x', userId: 'u1', direction: RampDirection.DEPOSIT },
      });
    });

    it('cotação vencida → pede uma nova', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(
        storedQuote({ expiresAt: new Date(Date.now() - 1000) }),
      );

      const { body } = await bodyOf(service.createDeposit('u1', 'rq_1'));

      expect(body.code).toBe('RAMP_QUOTE_EXPIRED');
      expect(provider.createDeposit).not.toHaveBeenCalled();
    });

    it('repetir com a mesma cotação devolve o mesmo depósito', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(storedQuote());
      prisma.onrampTransaction.findUnique.mockResolvedValue({
        id: 'dep_1',
        status: RampStatus.AWAITING_PAYMENT,
        fiatCurrency: 'MXN',
        amountBrl: D(20000),
        amountUsdc: D(1050),
        paymentInstructions: { method: 'spei', clabe: '646180000000000000' },
        createdAt: new Date(),
        completedAt: null,
      });

      const deposit = await service.createDeposit('u1', 'rq_1');

      expect(deposit.id).toBe('dep_1');
      expect(provider.createDeposit).not.toHaveBeenCalled();
    });

    it('cria esperando pagamento, com as instruções e sem id do provedor', async () => {
      const { service, prisma, provider, transitions } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(storedQuote());
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      provider.createDeposit.mockResolvedValue({
        depositRef: 'pi_provedor',
        status: RampStatus.PROCESSING,
        instructions: { method: 'spei', clabe: '646180000000000000' },
        pixCode: null,
      });

      const deposit = await service.createDeposit('u1', 'rq_1');

      // O cadastro do país da cotação guardada.
      expect(prisma.blindPayReceiver.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId_country: { userId: 'u1', country: 'MX' } },
        }),
      );
      expect(prisma.onrampTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          blindpayPayinId: 'pi_provedor',
          status: RampStatus.AWAITING_PAYMENT,
          rampQuoteId: 'rq_1',
          provider: 'blindpay',
        }),
      });
      expect(transitions.recordCreated).toHaveBeenCalledWith(
        prisma,
        'onramp',
        expect.objectContaining({
          id: 'dep_1',
          status: RampStatus.AWAITING_PAYMENT,
        }),
      );
      expect(deposit).toMatchObject({
        id: 'dep_1',
        direction: 'deposit',
        status: 'awaiting_payment',
        country: 'MX',
        method: 'spei',
        fiatAmount: '200.00',
        usdAmount: '10.50',
        paymentInstructions: { method: 'spei', clabe: '646180000000000000' },
        failure: null,
      });
      expect(JSON.stringify(deposit)).not.toContain('pi_provedor');
      expect(JSON.stringify(deposit)).not.toContain('qu_provedor');
    });
  });

  it('dois toques juntos no confirmar devolvem o mesmo depósito', async () => {
    const { service, prisma, provider } = createHarness();
    prisma.rampQuote.findFirst.mockResolvedValue(storedQuote());
    prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
    provider.createDeposit.mockResolvedValue({
      depositRef: 'pi_2',
      status: RampStatus.PROCESSING,
      instructions: null,
      pixCode: null,
    });
    const first = {
      id: 'dep_1',
      status: RampStatus.AWAITING_PAYMENT,
      fiatCurrency: 'MXN',
      amountBrl: D(20000),
      amountUsdc: D(1050),
      paymentInstructions: null,
      createdAt: new Date(),
      completedAt: null,
    };
    // Antes da criação não havia; depois do conflito, há o do outro toque.
    prisma.onrampTransaction.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(first);
    prisma.onrampTransaction.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    const deposit = await service.createDeposit('u1', 'rq_1');

    expect(deposit.id).toBe('dep_1');
  });

  describe('cotação já usada no provedor', () => {
    const used = () =>
      new ConflictException({ statusCode: 409, code: 'RAMP_QUOTE_USED' });
    const saved = {
      id: 'dep_1',
      status: RampStatus.AWAITING_PAYMENT,
      fiatCurrency: 'MXN',
      amountBrl: D(20000),
      amountUsdc: D(1050),
      paymentInstructions: null,
      createdAt: new Date(),
      completedAt: null,
    };

    it('o outro toque gravando: volta o depósito dele, sem outro pedido', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(storedQuote());
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      provider.createDeposit.mockRejectedValue(used());
      // Antes da chamada, nada; na primeira leitura depois, ainda nada; na
      // segunda, o do outro toque.
      prisma.onrampTransaction.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(saved);

      const deposit = await service.createDeposit('u1', 'rq_1');

      expect(deposit.id).toBe('dep_1');
      expect(provider.createDeposit).toHaveBeenCalledTimes(1);
      expect(prisma.onrampTransaction.create).not.toHaveBeenCalled();
    });

    it('resposta perdida: o depósito é achado no provedor pela cotação e gravado', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(storedQuote());
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      provider.createDeposit.mockRejectedValue(used());
      prisma.onrampTransaction.findUnique.mockResolvedValue(null);
      const instructions = { method: 'spei', clabe: '0123' };
      provider.findDeposit.mockResolvedValue({
        depositRef: 'pi_9',
        status: RampStatus.AWAITING_PAYMENT,
        instructions,
        pixCode: null,
      });

      const deposit = await service.createDeposit('u1', 'rq_1');

      expect(provider.findDeposit).toHaveBeenCalledWith({
        rail: expect.objectContaining({ country: 'MX' }),
        quoteRef: 'qu_provedor',
        customerRef: 'bp_r1',
      });
      expect(prisma.onrampTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          blindpayPayinId: 'pi_9',
          blindpayQuoteId: 'qu_provedor',
          rampQuoteId: 'rq_1',
          paymentInstructions: instructions,
          status: RampStatus.AWAITING_PAYMENT,
        }),
      });
      expect(deposit.id).toBe('dep_1');
    });

    it('nem gravado nem achado no provedor: 409 para fazer outra cotação', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(storedQuote());
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      provider.createDeposit.mockRejectedValue(used());
      prisma.onrampTransaction.findUnique.mockResolvedValue(null);

      await expect(service.createDeposit('u1', 'rq_1')).rejects.toMatchObject({
        response: { code: 'RAMP_QUOTE_USED' },
      });
      // A primeira leitura (antes) e as quatro de espera.
      expect(prisma.onrampTransaction.findUnique).toHaveBeenCalledTimes(5);
      expect(provider.findDeposit).toHaveBeenCalledTimes(1);
      expect(prisma.onrampTransaction.create).not.toHaveBeenCalled();
    });
  });

  describe('situação do depósito', () => {
    it('confere no provedor enquanto não fechou', async () => {
      const { service, prisma, ramp } = createHarness();
      const open = {
        id: 'dep_1',
        status: RampStatus.AWAITING_PAYMENT,
        blindpayPayinId: 'pi_1',
        fiatCurrency: 'MXN',
        amountBrl: D(20000),
        amountUsdc: D(1050),
        paymentInstructions: null,
        createdAt: new Date(),
        completedAt: null,
      };
      prisma.onrampTransaction.findFirst.mockResolvedValue(open);
      ramp.syncOnrampFromBlindPay.mockResolvedValue({
        ...open,
        status: RampStatus.FAILED,
        failureCode: 'PAYMENT_NOT_RECEIVED',
        completedAt: new Date(),
      });

      const deposit = await service.getDeposit('u1', 'dep_1');

      expect(ramp.syncOnrampFromBlindPay).toHaveBeenCalledWith('dep_1', 'u1');
      expect(deposit.status).toBe('failed');
      expect(deposit.failure).toEqual({ code: 'PAYMENT_NOT_RECEIVED' });
    });

    it.each([
      [RampStatus.REFUNDED, null, 'refunded', { code: 'PROVIDER_FAILED' }],
      [RampStatus.ON_HOLD, null, 'on_hold', null],
      [RampStatus.COMPLETED, null, 'completed', null],
    ])(
      '%s volta como %s, com o motivo só em falha e estorno',
      async (stored, failureCode, status, failure) => {
        const { service, prisma } = createHarness();
        prisma.onrampTransaction.findFirst.mockResolvedValue({
          id: 'dep_1',
          status: stored,
          failureCode,
          blindpayPayinId: null,
          fiatCurrency: 'MXN',
          amountBrl: D(20000),
          amountUsdc: D(1050),
          paymentInstructions: null,
          createdAt: new Date(),
          completedAt: null,
        });

        const deposit = await service.getDeposit('u1', 'dep_1');

        expect(deposit.status).toBe(status);
        expect(deposit.failure).toEqual(failure);
      },
    );

    it('de outra conta → não encontrado', async () => {
      const { service, prisma } = createHarness();
      prisma.onrampTransaction.findFirst.mockResolvedValue(null);

      const { status } = await bodyOf(service.getDeposit('u1', 'dep_x'));

      expect(status).toBe(404);
    });
  });

  describe('saque', () => {
    const BANK = {
      id: 'ba1',
      type: 'spei_bitso',
      blindpayBankAccountId: 'bp_ba1',
    };

    it('acima do máximo recusa antes de chamar o provedor', async () => {
      const { service, prisma, provider } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      prisma.blindPayBankAccount.findFirst.mockResolvedValue(BANK);

      const { body } = await bodyOf(
        service.quoteWithdrawal('u1', { country: 'MX', amountUsd: '10000.01' }),
      );

      expect(body.code).toBe('RAMP_AMOUNT_ABOVE_MAX');
      expect(provider.quoteWithdrawal).not.toHaveBeenCalled();
    });

    it('sem conta para receber → pede a conta', async () => {
      const { service, prisma } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      prisma.blindPayBankAccount.findFirst.mockResolvedValue(null);

      const { body } = await bodyOf(
        service.quoteWithdrawal('u1', { country: 'MX', amountUsd: '20' }),
      );

      expect(body.code).toBe('RAMP_BANK_ACCOUNT_MISSING');
    });

    it('cria esperando assinatura, com a autorização e a linha de confiança', async () => {
      const { service, prisma, provider, transitions } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(
        storedQuote({
          direction: RampDirection.WITHDRAW,
          bankAccountId: 'ba1',
          blockchainWalletId: null,
          usdAmount: D(2000),
          fiatAmount: D(35000),
        }),
      );
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      prisma.blindPayBankAccount.findFirst.mockResolvedValue(BANK);
      provider.prepareWithdrawal.mockResolvedValue({
        delegationXdr: 'DELEGACAO',
        trustlineXdr: 'TRUSTLINE',
      });

      const withdrawal = await service.createWithdrawal('u1', 'rq_1');

      expect(provider.prepareWithdrawal).toHaveBeenCalledWith({
        quoteRef: 'qu_provedor',
        senderAddress: 'GWALLET',
      });
      const data = prisma.offrampTransaction.create.mock.calls[0][0].data;
      // Milionésimos de dólar, como no saque de hoje: US$ 20.
      expect(data.amountUsdc.toString()).toBe('20000000');
      expect(data.status).toBe(RampStatus.DELEGATION_NEEDED);
      expect(transitions.recordCreated).toHaveBeenCalledWith(
        prisma,
        'offramp',
        expect.objectContaining({
          id: 'saq_1',
          status: RampStatus.DELEGATION_NEEDED,
        }),
      );
      expect(withdrawal).toMatchObject({
        direction: 'withdrawal',
        status: 'awaiting_signature',
        usdAmount: '20.00',
        fiatAmount: '350.00',
        signing: { delegationXdr: 'DELEGACAO', trustlineXdr: 'TRUSTLINE' },
      });
    });

    it('situação traz a previsão de chegada e sincroniza quando mudou', async () => {
      const { service, prisma, provider, ramp } = createHarness();
      const open = {
        id: 'saq_1',
        provider: 'blindpay',
        status: RampStatus.PROCESSING,
        blindpayPayoutId: 'po_1',
        fiatCurrency: 'MXN',
        amountBrl: D(35000),
        amountUsdc: D(20000000),
        unsignedDelegationXdr: 'X',
        senderWalletAddress: 'GWALLET',
        createdAt: new Date(),
        completedAt: null,
      };
      prisma.offrampTransaction.findFirst.mockResolvedValue(open);
      provider.getWithdrawal.mockResolvedValue({
        status: RampStatus.REFUNDED,
        estimatedArrival: '30 min',
      });
      ramp.syncOfframpFromBlindPay.mockResolvedValue({
        ...open,
        status: RampStatus.REFUNDED,
      });

      const withdrawal = await service.getWithdrawal('u1', 'saq_1');

      expect(ramp.syncOfframpFromBlindPay).toHaveBeenCalledWith('saq_1', 'u1');
      expect(withdrawal).toMatchObject({
        status: 'refunded',
        estimatedArrival: '30 min',
        signing: null,
      });
    });

    it('assinatura passa pelo envio de hoje, com o patrocínio da taxa', async () => {
      const { service, prisma, ramp } = createHarness();
      const txn = {
        id: 'saq_1',
        provider: 'blindpay',
        status: RampStatus.DELEGATION_NEEDED,
        fiatCurrency: 'MXN',
        amountBrl: D(35000),
        amountUsdc: D(20000000),
        createdAt: new Date(),
        completedAt: null,
      };
      prisma.offrampTransaction.findFirst.mockResolvedValue(txn);
      ramp.submitOfframp.mockResolvedValue({
        ...txn,
        status: RampStatus.PROCESSING,
      });

      const withdrawal = await service.signWithdrawal(
        'u1',
        'saq_1',
        'ASSINADO',
      );

      expect(ramp.submitOfframp).toHaveBeenCalledWith('saq_1', 'u1', {
        userId: 'u1',
        signedDelegationHash: 'ASSINADO',
      });
      expect(withdrawal.status).toBe('processing');
    });

    it('a BlindPay não respondeu: fica "processando", com o envio marcado', async () => {
      const { service, prisma, ramp, provider } = createHarness();
      const txn = {
        id: 'saq_1',
        provider: 'blindpay',
        status: RampStatus.DELEGATION_NEEDED,
        signedDelegationHash: null,
        fiatCurrency: 'MXN',
        amountBrl: D(35000),
        amountUsdc: D(20000000),
        createdAt: new Date(),
        completedAt: null,
      };
      prisma.offrampTransaction.findFirst.mockResolvedValue(txn);
      prisma.offrampTransaction.findUnique.mockResolvedValue({
        ...txn,
        signedDelegationHash: 'ASSINADO',
      });
      ramp.submitOfframp.mockRejectedValue(new Error('502'));

      const withdrawal = await service.signWithdrawal(
        'u1',
        'saq_1',
        'ASSINADO',
      );

      expect(withdrawal.status).toBe('processing');
      expect(provider.translateError).not.toHaveBeenCalled();
    });

    it('a BlindPay recusou: o erro dela, traduzido', async () => {
      const { service, prisma, ramp, provider } = createHarness();
      const txn = {
        id: 'saq_1',
        provider: 'blindpay',
        status: RampStatus.DELEGATION_NEEDED,
        signedDelegationHash: null,
      };
      prisma.offrampTransaction.findFirst.mockResolvedValue(txn);
      prisma.offrampTransaction.findUnique.mockResolvedValue(txn);
      const refused = new BadRequestException('quote_expired');
      ramp.submitOfframp.mockRejectedValue(refused);

      await expect(
        service.signWithdrawal('u1', 'saq_1', 'ASSINADO'),
      ).rejects.toBe(refused);
      expect(provider.translateError).toHaveBeenCalledWith(refused);
    });

    it.each([
      [
        'assinar',
        (s: RampOrdersService) => s.signWithdrawal('u1', 'saq_1', 'X'),
      ],
      ['renovar', (s: RampOrdersService) => s.refreshWithdrawal('u1', 'saq_1')],
    ])('%s depois do prazo é recusado antes do provedor', async (_, act) => {
      const { service, prisma, ramp } = createHarness();
      prisma.offrampTransaction.findFirst.mockResolvedValue({
        id: 'saq_1',
        provider: 'blindpay',
        status: RampStatus.EXPIRED,
      });

      const { status, body } = await bodyOf(act(service));

      expect(status).toBe(409);
      expect(body.code).toBe('RAMP_WITHDRAWAL_EXPIRED');
      expect(ramp.submitOfframp).not.toHaveBeenCalled();
      expect(ramp.refreshOfframpDelegation).not.toHaveBeenCalled();
    });

    it('expirado aparece como "expired", sem assinatura nem motivo', async () => {
      const { service, prisma } = createHarness();
      prisma.offrampTransaction.findFirst.mockResolvedValue({
        id: 'saq_1',
        provider: 'blindpay',
        status: RampStatus.EXPIRED,
        blindpayPayoutId: null,
        fiatCurrency: 'MXN',
        amountBrl: D(35000),
        amountUsdc: D(20000000),
        unsignedDelegationXdr: 'X',
        failureCode: null,
        createdAt: new Date(),
        completedAt: new Date(),
      });

      const withdrawal = await service.getWithdrawal('u1', 'saq_1');

      expect(withdrawal).toMatchObject({
        status: 'expired',
        signing: null,
        failure: null,
      });
    });
  });

  describe('conciliação', () => {
    const DEPOSIT = {
      id: 'dep_1',
      provider: 'blindpay',
      status: RampStatus.AWAITING_PAYMENT,
      blindpayPayinId: 'pi_1',
      fiatCurrency: 'MXN',
      paymentInstructions: null,
    };
    const WITHDRAWAL = {
      id: 'saq_1',
      provider: 'blindpay',
      status: RampStatus.PROCESSING,
      blindpayPayoutId: 'po_1',
      fiatCurrency: 'MXN',
    };

    it('depósito: aplica o que o provedor diz, com a origem e o motivo', async () => {
      const { service, provider, transitions, prisma } = createHarness();
      provider.getDeposit.mockResolvedValue({
        status: RampStatus.FAILED,
        instructions: null,
        failureCode: 'PAYMENT_NOT_RECEIVED',
      });

      const after = await service.reconcileDeposit(DEPOSIT as any);

      expect(provider.getDeposit).toHaveBeenCalledWith({
        rail: expect.objectContaining({ country: 'MX' }),
        depositRef: 'pi_1',
      });
      expect(transitions.deposit).toHaveBeenCalledWith(DEPOSIT, {
        status: RampStatus.FAILED,
        source: RampEventSource.RECONCILIATION,
        failureCode: 'PAYMENT_NOT_RECEIVED',
      });
      expect(prisma.onrampTransaction.update).not.toHaveBeenCalled();
      expect(after.status).toBe(RampStatus.FAILED);
    });

    it('depósito: completa a instrução de pagamento que chegou atrasada', async () => {
      const { service, provider, prisma } = createHarness();
      const instructions = { method: 'spei', clabe: '0123' };
      provider.getDeposit.mockResolvedValue({
        status: RampStatus.AWAITING_PAYMENT,
        instructions,
        failureCode: null,
      });

      await service.reconcileDeposit(DEPOSIT as any);

      expect(prisma.onrampTransaction.update).toHaveBeenCalledWith({
        where: { id: 'dep_1' },
        data: { paymentInstructions: instructions },
      });
    });

    it('depósito sem id no provedor não consulta', async () => {
      const { service, provider, transitions } = createHarness();

      await service.reconcileDeposit({
        ...DEPOSIT,
        blindpayPayinId: null,
      } as any);

      expect(provider.getDeposit).not.toHaveBeenCalled();
      expect(transitions.deposit).not.toHaveBeenCalled();
    });

    it('saque: aplica o estorno com o motivo', async () => {
      const { service, provider, transitions } = createHarness();
      provider.getWithdrawal.mockResolvedValue({
        status: RampStatus.REFUNDED,
        estimatedArrival: null,
        failureCode: 'BANK_TRANSFER_FAILED',
      });

      await service.reconcileWithdrawal(WITHDRAWAL as any);

      expect(provider.getWithdrawal).toHaveBeenCalledWith({
        withdrawalRef: 'po_1',
      });
      expect(transitions.withdrawal).toHaveBeenCalledWith(WITHDRAWAL, {
        status: RampStatus.REFUNDED,
        source: RampEventSource.RECONCILIATION,
        failureCode: 'BANK_TRANSFER_FAILED',
      });
    });

    describe('saque que saiu da carteira sem o id da BlindPay', () => {
      const LOST = {
        ...WITHDRAWAL,
        blindpayPayoutId: null,
        receiverId: 'rcv_1',
        blindpayQuoteId: 'qu_1',
        signedDelegationHash: 'assinada',
      };

      it('é achado pela cotação, recebe o id e é conferido', async () => {
        const { service, provider, transitions, prisma } = createHarness();
        prisma.blindPayReceiver.findUnique.mockResolvedValue({
          blindpayReceiverId: 're_1',
        });
        provider.findWithdrawalRef.mockResolvedValue('po_9');
        provider.getWithdrawal.mockResolvedValue({
          status: RampStatus.COMPLETED,
          estimatedArrival: null,
          failureCode: null,
        });

        await service.reconcileWithdrawal(LOST as any);

        expect(prisma.blindPayReceiver.findUnique).toHaveBeenCalledWith({
          where: { id: 'rcv_1' },
          select: { blindpayReceiverId: true },
        });
        expect(provider.findWithdrawalRef).toHaveBeenCalledWith({
          quoteRef: 'qu_1',
          customerRef: 're_1',
        });
        expect(prisma.offrampTransaction.updateMany).toHaveBeenCalledWith({
          where: { id: 'saq_1', blindpayPayoutId: null },
          data: { blindpayPayoutId: 'po_9' },
        });
        expect(provider.getWithdrawal).toHaveBeenCalledWith({
          withdrawalRef: 'po_9',
        });
        expect(transitions.withdrawal).toHaveBeenCalledWith(LOST, {
          status: RampStatus.COMPLETED,
          source: RampEventSource.RECONCILIATION,
          failureCode: null,
        });
      });

      it('não achado na BlindPay: nada muda', async () => {
        const { service, provider, transitions, prisma } = createHarness();
        prisma.blindPayReceiver.findUnique.mockResolvedValue({
          blindpayReceiverId: 're_1',
        });

        await service.reconcileWithdrawal(LOST as any);

        expect(provider.findWithdrawalRef).toHaveBeenCalled();
        expect(prisma.offrampTransaction.updateMany).not.toHaveBeenCalled();
        expect(provider.getWithdrawal).not.toHaveBeenCalled();
        expect(transitions.withdrawal).not.toHaveBeenCalled();
      });

      it('sem o envio marcado, nem procura', async () => {
        const { service, provider } = createHarness();

        await service.reconcileWithdrawal({
          ...LOST,
          signedDelegationHash: null,
        } as any);

        expect(provider.findWithdrawalRef).not.toHaveBeenCalled();
      });

      it('na conferência manual, sai do "não chegou ao provedor"', async () => {
        const { service, provider, transitions, prisma } = createHarness();
        prisma.offrampTransaction.findUnique.mockResolvedValue(LOST);
        prisma.blindPayReceiver.findUnique.mockResolvedValue({
          blindpayReceiverId: 're_1',
        });
        provider.findWithdrawalRef.mockResolvedValue('po_9');
        provider.getWithdrawal.mockResolvedValue({
          status: RampStatus.COMPLETED,
          estimatedArrival: null,
          failureCode: null,
        });

        const result = await service.reconcileManually(
          RampDirection.WITHDRAW,
          'saq_1',
          'act_3',
        );

        expect(transitions.withdrawal).toHaveBeenCalledWith(LOST, {
          status: RampStatus.COMPLETED,
          source: RampEventSource.MANUAL,
          failureCode: null,
          adminActionId: 'act_3',
        });
        expect(result).toMatchObject({
          atProvider: RampStatus.COMPLETED,
          after: RampStatus.COMPLETED,
          changed: true,
        });
      });
    });

    it('saque sem assinatura: expira pela regra, sem consultar o provedor', async () => {
      const { service, provider, transitions } = createHarness();
      const unsigned = {
        ...WITHDRAWAL,
        status: RampStatus.DELEGATION_NEEDED,
        blindpayPayoutId: null,
      };

      const after = await service.expireWithdrawal(unsigned as any);

      expect(transitions.withdrawal).toHaveBeenCalledWith(unsigned, {
        status: RampStatus.EXPIRED,
        source: RampEventSource.RECONCILIATION,
      });
      expect(provider.getWithdrawal).not.toHaveBeenCalled();
      expect(after.status).toBe(RampStatus.EXPIRED);
    });
  });

  describe('conferência manual', () => {
    const DEPOSIT = {
      id: 'dep_1',
      userId: 'u1',
      provider: 'blindpay',
      status: RampStatus.AWAITING_PAYMENT,
      blindpayPayinId: 'pi_1',
      fiatCurrency: 'MXN',
      paymentInstructions: null,
    };
    const WITHDRAWAL = {
      id: 'saq_1',
      userId: 'u1',
      provider: 'blindpay',
      status: RampStatus.PROCESSING,
      blindpayPayoutId: 'po_1',
      fiatCurrency: 'MXN',
    };

    it('depósito: aplica o que o provedor diz como MANUAL, ligado à ação', async () => {
      const { service, provider, transitions, prisma } = createHarness();
      prisma.onrampTransaction.findUnique.mockResolvedValue(DEPOSIT);
      provider.getDeposit.mockResolvedValue({
        status: RampStatus.COMPLETED,
        instructions: null,
        failureCode: null,
      });

      const result = await service.reconcileManually(
        RampDirection.DEPOSIT,
        'dep_1',
        'act_1',
      );

      expect(transitions.deposit).toHaveBeenCalledWith(DEPOSIT, {
        status: RampStatus.COMPLETED,
        source: RampEventSource.MANUAL,
        failureCode: null,
        webhookEventId: undefined,
        adminActionId: 'act_1',
      });
      expect(prisma.onrampTransaction.update).toHaveBeenCalledWith({
        where: { id: 'dep_1' },
        data: { reconciledAt: expect.any(Date) },
      });
      expect(result).toEqual({
        direction: RampDirection.DEPOSIT,
        id: 'dep_1',
        provider: 'blindpay',
        before: RampStatus.AWAITING_PAYMENT,
        atProvider: RampStatus.COMPLETED,
        after: RampStatus.COMPLETED,
        changed: true,
      });
    });

    it('estado final não volta atrás: mostra o do provedor ao lado do nosso', async () => {
      const { service, provider, transitions, prisma } = createHarness();
      const done = { ...WITHDRAWAL, status: RampStatus.COMPLETED };
      prisma.offrampTransaction.findUnique.mockResolvedValue(done);
      provider.getWithdrawal.mockResolvedValue({
        status: RampStatus.PROCESSING,
        estimatedArrival: null,
        failureCode: null,
      });
      // A regra recusa a volta e devolve a operação como estava.
      transitions.withdrawal.mockImplementation((txn) => Promise.resolve(txn));

      const result = await service.reconcileManually(
        RampDirection.WITHDRAW,
        'saq_1',
        'act_2',
      );

      expect(transitions.withdrawal).toHaveBeenCalledWith(done, {
        status: RampStatus.PROCESSING,
        source: RampEventSource.MANUAL,
        failureCode: null,
        adminActionId: 'act_2',
      });
      expect(result).toMatchObject({
        before: RampStatus.COMPLETED,
        atProvider: RampStatus.PROCESSING,
        after: RampStatus.COMPLETED,
        changed: false,
      });
    });

    it('operação que não existe: 404, sem consultar o provedor', async () => {
      const { service, provider } = createHarness();

      const { status, body } = await bodyOf(
        service.reconcileManually(RampDirection.DEPOSIT, 'nada', 'act_1'),
      );

      expect(status).toBe(404);
      expect(body.code).toBe('RAMP_TRANSACTION_NOT_FOUND');
      expect(provider.getDeposit).not.toHaveBeenCalled();
    });

    it('saque que não chegou ao provedor: 409, nada muda', async () => {
      const { service, provider, transitions, prisma } = createHarness();
      prisma.offrampTransaction.findUnique.mockResolvedValue({
        ...WITHDRAWAL,
        status: RampStatus.DELEGATION_NEEDED,
        blindpayPayoutId: null,
      });

      const { status, body } = await bodyOf(
        service.reconcileManually(RampDirection.WITHDRAW, 'saq_1', 'act_1'),
      );

      expect(status).toBe(409);
      expect(body.code).toBe('RAMP_NOT_AT_PROVIDER');
      expect(provider.getWithdrawal).not.toHaveBeenCalled();
      expect(transitions.withdrawal).not.toHaveBeenCalled();
      expect(prisma.offrampTransaction.update).not.toHaveBeenCalled();
    });

    it('falha do provedor sai traduzida e não marca a conferência', async () => {
      const { service, provider, prisma } = createHarness();
      prisma.onrampTransaction.findUnique.mockResolvedValue(DEPOSIT);
      const translated = new HttpException('parceiro fora', 502);
      provider.getDeposit.mockRejectedValue(new Error('timeout'));
      provider.translateError.mockReturnValue(translated);

      await expect(
        service.reconcileManually(RampDirection.DEPOSIT, 'dep_1', 'act_1'),
      ).rejects.toBe(translated);
      expect(prisma.onrampTransaction.update).not.toHaveBeenCalled();
    });
  });

  describe('Etherfuse no México', () => {
    const BANK = {
      id: 'ba1',
      type: 'spei_bitso',
      blindpayBankAccountId: 'bp_ba1',
      details: { spei_clabe: EF_ACCOUNT.bankClabe },
    };
    const SPEI = {
      method: 'spei',
      clabe: '012180001234567897',
      reference: 'REF1',
      amount: '200.00',
      deadline: '2026-12-08T20:25:00.000Z',
    };

    function withdrawal(extra: Record<string, unknown> = {}) {
      return {
        id: 'saq_1',
        userId: 'u1',
        provider: 'etherfuse',
        status: RampStatus.DELEGATION_NEEDED,
        blindpayPayoutId: null,
        etherfuseOrderId: null,
        blindpayQuoteId: 'ord_1',
        unsignedDelegationXdr: 'MONTADA',
        senderWalletAddress: 'GWALLET',
        fiatCurrency: 'MXN',
        amountBrl: D(35000),
        amountUsdc: D(20000000),
        failureCode: null,
        createdAt: new Date(),
        completedAt: null,
        ...extra,
      };
    }

    it('cotação de depósito usa a carteira, a CLABE e o cliente da Etherfuse', async () => {
      const { service, prisma, etherfuse, provider, etherfuseKyc } =
        createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));

      const quote = await service.quoteDeposit('u1', {
        country: 'MX',
        provider: 'etherfuse',
        amount: '200',
      });

      expect(etherfuseKyc.readyAccount).toHaveBeenCalledWith('u1');
      expect(etherfuse.quoteDeposit).toHaveBeenCalledWith(
        expect.objectContaining({
          walletRef: 'ef_wallet',
          bankAccountRef: 'ef_bank',
          customerRef: 'org_1',
        }),
      );
      expect(provider.quoteDeposit).not.toHaveBeenCalled();
      expect(quote.provider).toBe('etherfuse');
      expect(prisma.rampQuote.create.mock.calls[0][0].data.provider).toBe(
        'etherfuse',
      );
    });

    it('sem o cadastro da Etherfuse pronto, recusa antes de cotar', async () => {
      const { service, prisma, etherfuse, etherfuseKyc } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      etherfuseKyc.readyAccount.mockRejectedValue(
        new ForbiddenException({ code: 'RAMP_KYC_REQUIRED' }),
      );

      const { status, body } = await bodyOf(
        service.quoteDeposit('u1', {
          country: 'MX',
          provider: 'etherfuse',
          amount: '200',
        }),
      );

      expect(status).toBe(403);
      expect(body.code).toBe('RAMP_KYC_REQUIRED');
      expect(etherfuse.quoteDeposit).not.toHaveBeenCalled();
    });

    it('depósito grava o pedido da Etherfuse e o final da CLABE de origem', async () => {
      const { service, prisma, etherfuse } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(
        storedQuote({ provider: 'etherfuse', providerQuoteId: 'ord_1' }),
      );
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      etherfuse.createDeposit.mockResolvedValue({
        depositRef: 'ord_1',
        pixCode: null,
        status: RampStatus.AWAITING_PAYMENT,
        instructions: SPEI,
        failureCode: null,
      });

      const deposit = await service.createDeposit('u1', 'rq_1');

      expect(etherfuse.createDeposit).toHaveBeenCalledWith(
        expect.objectContaining({ quoteRef: 'ord_1', customerRef: 'org_1' }),
      );
      const data = prisma.onrampTransaction.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        etherfuseOrderId: 'ord_1',
        blindpayPayinId: null,
        provider: 'etherfuse',
      });
      expect(deposit.paymentInstructions).toEqual({
        ...SPEI,
        sourceClabeEnding: '0004',
      });
    });

    it('depósito da Etherfuse confere o USDC na carteira registrada', async () => {
      const { service, prisma, etherfuse, trustlines } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(
        storedQuote({ provider: 'etherfuse', providerQuoteId: 'ord_1' }),
      );
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      prisma.walletAccount.findFirst.mockResolvedValue({ id: 'wa_1' });
      etherfuse.createDeposit.mockResolvedValue({
        depositRef: 'ord_1',
        pixCode: null,
        status: RampStatus.AWAITING_PAYMENT,
        instructions: SPEI,
        failureCode: null,
      });

      await service.createDeposit('u1', 'rq_1');

      expect(prisma.walletAccount.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'u1', stellarAddress: 'GWALLET', isActive: true },
        }),
      );
      expect(trustlines.ensureTrustline).toHaveBeenCalledWith({
        userId: 'u1',
        walletAccountId: 'wa_1',
        assetSymbol: 'USDC',
      });
      expect(etherfuse.createDeposit).toHaveBeenCalled();
    });

    it('depósito da Etherfuse sem o USDC na carteira: 409 com o pedido de autorização, sem pedido', async () => {
      const { service, prisma, etherfuse, trustlines } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(
        storedQuote({ provider: 'etherfuse', providerQuoteId: 'ord_1' }),
      );
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      prisma.walletAccount.findFirst.mockResolvedValue({ id: 'wa_1' });
      trustlines.ensureTrustline.mockResolvedValue({
        required: true,
        assetId: 'USDC:GISSUER',
        unsignedXdr: 'XDR_PATROCINADO',
        expiresAt: new Date(),
      });

      const { status, body } = await bodyOf(
        service.createDeposit('u1', 'rq_1'),
      );

      expect(status).toBe(409);
      expect(body).toMatchObject({
        code: 'TRUSTLINE_REQUIRED',
        details: {
          walletAccountId: 'wa_1',
          assetSymbol: 'USDC',
          unsignedXdr: 'XDR_PATROCINADO',
        },
      });
      expect(etherfuse.createDeposit).not.toHaveBeenCalled();
      expect(prisma.onrampTransaction.create).not.toHaveBeenCalled();
    });

    it('depósito da BlindPay não confere a carteira', async () => {
      const { service, prisma, provider, trustlines } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(storedQuote());
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      provider.createDeposit.mockResolvedValue({
        depositRef: 'pi_1',
        pixCode: null,
        status: RampStatus.AWAITING_PAYMENT,
        instructions: SPEI,
        failureCode: null,
      });

      await service.createDeposit('u1', 'rq_1');

      expect(trustlines.ensureTrustline).not.toHaveBeenCalled();
    });

    it('situação do depósito consulta a Etherfuse, não o caminho da BlindPay', async () => {
      const { service, prisma, etherfuse, ramp, transitions } = createHarness();
      prisma.onrampTransaction.findFirst.mockResolvedValue({
        id: 'dep_1',
        userId: 'u1',
        provider: 'etherfuse',
        status: RampStatus.AWAITING_PAYMENT,
        blindpayPayinId: null,
        etherfuseOrderId: 'ord_1',
        fiatCurrency: 'MXN',
        amountBrl: D(20000),
        amountUsdc: D(1050),
        paymentInstructions: SPEI,
        createdAt: new Date(),
        completedAt: null,
      });
      etherfuse.getDeposit.mockResolvedValue({
        status: RampStatus.PROCESSING,
        instructions: SPEI,
        failureCode: null,
      });

      const deposit = await service.getDeposit('u1', 'dep_1');

      expect(etherfuse.getDeposit).toHaveBeenCalledWith(
        expect.objectContaining({ depositRef: 'ord_1', customerRef: 'org_1' }),
      );
      expect(transitions.deposit).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'dep_1' }),
        expect.objectContaining({
          status: RampStatus.PROCESSING,
          source: RampEventSource.SYNC,
        }),
      );
      expect(ramp.syncOnrampFromBlindPay).not.toHaveBeenCalled();
      expect(deposit.status).toBe('processing');
    });

    it('saque para outra CLABE que não a registrada é recusado', async () => {
      const { service, prisma, etherfuse } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      prisma.blindPayBankAccount.findFirst.mockResolvedValue({
        ...BANK,
        details: { spei_clabe: '002180700000000001' },
      });

      const { status, body } = await bodyOf(
        service.quoteWithdrawal('u1', {
          country: 'MX',
          provider: 'etherfuse',
          amountUsd: '20',
        }),
      );

      expect(status).toBe(409);
      expect(body.code).toBe('RAMP_BANK_ACCOUNT_MISSING');
      expect(etherfuse.quoteWithdrawal).not.toHaveBeenCalled();
    });

    it('cotação de saque sai da carteira para a CLABE da Etherfuse', async () => {
      const { service, prisma, etherfuse } = createHarness();
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      prisma.blindPayBankAccount.findFirst.mockResolvedValue(BANK);
      etherfuse.quoteWithdrawal.mockResolvedValue({
        ...PROVIDER_QUOTE,
        usdCents: 2000,
        fiatMinor: 35000,
      });

      await service.quoteWithdrawal('u1', {
        country: 'MX',
        provider: 'etherfuse',
        amountUsd: '20',
      });

      expect(etherfuse.quoteWithdrawal).toHaveBeenCalledWith({
        bankAccountRef: 'ef_bank',
        usdCents: 2000,
        walletRef: 'ef_wallet',
        customerRef: 'org_1',
      });
    });

    it('criação do saque monta o envio a partir da carteira registrada', async () => {
      const { service, prisma, etherfuse } = createHarness();
      prisma.rampQuote.findFirst.mockResolvedValue(
        storedQuote({
          direction: RampDirection.WITHDRAW,
          provider: 'etherfuse',
          providerQuoteId: 'ord_1',
          bankAccountId: 'ba1',
          blockchainWalletId: null,
          usdAmount: D(2000),
          fiatAmount: D(35000),
        }),
      );
      prisma.blindPayReceiver.findUnique.mockResolvedValue(receiver('MX'));
      prisma.blindPayBankAccount.findFirst.mockResolvedValue(BANK);
      etherfuse.prepareWithdrawal.mockResolvedValue({
        delegationXdr: 'MONTADA',
        trustlineXdr: null,
      });

      const created = await service.createWithdrawal('u1', 'rq_1');

      expect(etherfuse.prepareWithdrawal).toHaveBeenCalledWith({
        quoteRef: 'ord_1',
        senderAddress: 'GWALLET',
        customerRef: 'org_1',
      });
      const data = prisma.offrampTransaction.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        blindpayQuoteId: 'ord_1',
        unsignedDelegationXdr: 'MONTADA',
        provider: 'etherfuse',
      });
      expect(created.signing).toEqual({
        delegationXdr: 'MONTADA',
        trustlineXdr: null,
      });
    });

    it('assinatura grava o envio antes de transmitir, envia e grava o pedido', async () => {
      const { service, prisma, etherfuse, ramp, transitions, stellar } =
        createHarness();
      prisma.offrampTransaction.findFirst.mockResolvedValue(withdrawal());
      etherfuse.submitWithdrawal.mockResolvedValue({
        withdrawalRef: 'ord_1',
        txHash: 'hash_1',
      });

      const sent = await service.signWithdrawal('u1', 'saq_1', 'ASSINADA');

      expect(stellar.transactionHash).toHaveBeenCalledWith('MONTADA');
      // A marca do envio (o pedido já está na cotação) sai antes da rede.
      expect(prisma.offrampTransaction.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'saq_1',
          status: RampStatus.DELEGATION_NEEDED,
          signedDelegationHash: null,
          blindpayQuoteId: 'ord_1',
        },
        data: { signedDelegationHash: 'hash_interno' },
      });
      expect(
        prisma.offrampTransaction.updateMany.mock.invocationCallOrder[0],
      ).toBeLessThan(etherfuse.submitWithdrawal.mock.invocationCallOrder[0]);
      expect(etherfuse.submitWithdrawal).toHaveBeenCalledWith({
        quoteRef: 'ord_1',
        senderAddress: 'GWALLET',
        signedXdr: 'ASSINADA',
        expectedXdr: 'MONTADA',
      });
      expect(transitions.withdrawal).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'saq_1',
          signedDelegationHash: 'hash_interno',
        }),
        { status: RampStatus.PROCESSING, source: RampEventSource.APP },
        { etherfuseOrderId: 'ord_1' },
      );
      expect(ramp.submitOfframp).not.toHaveBeenCalled();
      expect(sent.status).toBe('processing');
    });

    it('a rede não respondeu: fica "processando", marcado para a conferência', async () => {
      const { service, prisma, etherfuse, transitions } = createHarness();
      prisma.offrampTransaction.findFirst.mockResolvedValue(withdrawal());
      etherfuse.submitWithdrawal.mockRejectedValue(
        new StellarSubmissionUncertainError('Transaction failed: timeout'),
      );

      const sent = await service.signWithdrawal('u1', 'saq_1', 'ASSINADA');

      expect(sent.status).toBe('processing');
      expect(sent.signing).toBeNull();
      // Só a marca: nada desfeito, nada dado como enviado.
      expect(prisma.offrampTransaction.updateMany).toHaveBeenCalledTimes(1);
      expect(transitions.withdrawal).not.toHaveBeenCalled();
    });

    it('a rede recusou: nada saiu, tira a marca e devolve o erro', async () => {
      const { service, prisma, etherfuse, transitions } = createHarness();
      prisma.offrampTransaction.findFirst.mockResolvedValue(withdrawal());
      etherfuse.submitWithdrawal.mockRejectedValue(
        new BadRequestException('Transaction failed: tx_bad_seq'),
      );

      await expect(
        service.signWithdrawal('u1', 'saq_1', 'ASSINADA'),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.offrampTransaction.updateMany).toHaveBeenLastCalledWith({
        where: {
          id: 'saq_1',
          status: RampStatus.DELEGATION_NEEDED,
          signedDelegationHash: 'hash_interno',
        },
        data: { signedDelegationHash: null },
      });
      expect(transitions.withdrawal).not.toHaveBeenCalled();
    });

    it('outro toque marcou o envio antes: não transmite de novo', async () => {
      const { service, prisma, etherfuse } = createHarness();
      prisma.offrampTransaction.findFirst.mockResolvedValue(withdrawal());
      prisma.offrampTransaction.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.offrampTransaction.findUnique.mockResolvedValue(
        withdrawal({ signedDelegationHash: 'hash_interno' }),
      );

      const sent = await service.signWithdrawal('u1', 'saq_1', 'ASSINADA');

      expect(etherfuse.submitWithdrawal).not.toHaveBeenCalled();
      expect(sent.status).toBe('processing');
    });

    describe('envio marcado, sem resultado', () => {
      const marked = () => withdrawal({ signedDelegationHash: 'hash_interno' });

      it('entrou na rede: assinar de novo não transmite, o saque segue com o pedido', async () => {
        const { service, prisma, etherfuse, transitions, stellar } =
          createHarness();
        prisma.offrampTransaction.findFirst.mockResolvedValue(marked());
        stellar.transactionOutcome.mockResolvedValue('success');

        const sent = await service.signWithdrawal('u1', 'saq_1', 'ASSINADA');

        expect(stellar.transactionOutcome).toHaveBeenCalledWith('hash_interno');
        expect(etherfuse.submitWithdrawal).not.toHaveBeenCalled();
        expect(transitions.withdrawal).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'saq_1' }),
          { status: RampStatus.PROCESSING, source: RampEventSource.APP },
          { etherfuseOrderId: 'ord_1' },
        );
        expect(sent.status).toBe('processing');
      });

      it('fora da rede, ainda no prazo: renovar não faz cotação nova e segue "processando"', async () => {
        const { service, prisma, etherfuse } = createHarness();
        prisma.offrampTransaction.findFirst.mockResolvedValue(marked());

        const refreshed = await service.refreshWithdrawal('u1', 'saq_1');

        expect(etherfuse.quoteWithdrawal).not.toHaveBeenCalled();
        expect(refreshed.status).toBe('processing');
        expect(refreshed.signing).toBeNull();
      });

      it.each([
        ['entrou com falha', 'failed', false],
        ['o prazo acabou sem ela entrar', null, true],
      ])(
        '%s: nada saiu, tira a marca e volta a esperar a assinatura',
        async (_, outcome, expired) => {
          const { service, prisma, stellar } = createHarness();
          prisma.offrampTransaction.findFirst.mockResolvedValue(marked());
          prisma.offrampTransaction.findUnique.mockResolvedValue(withdrawal());
          stellar.transactionOutcome.mockResolvedValue(outcome);
          stellar.transactionExpired.mockReturnValue(expired);

          const current = await service.getWithdrawal('u1', 'saq_1');

          expect(prisma.offrampTransaction.updateMany).toHaveBeenCalledWith({
            where: {
              id: 'saq_1',
              status: RampStatus.DELEGATION_NEEDED,
              signedDelegationHash: 'hash_interno',
            },
            data: { signedDelegationHash: null },
          });
          expect(current.status).toBe('awaiting_signature');
        },
      );
    });

    it('segundo toque no assinar, com o envio já feito, não envia de novo', async () => {
      const { service, prisma, etherfuse } = createHarness();
      prisma.offrampTransaction.findFirst.mockResolvedValue(
        withdrawal({
          status: RampStatus.PROCESSING,
          etherfuseOrderId: 'ord_1',
        }),
      );

      const sent = await service.signWithdrawal('u1', 'saq_1', 'ASSINADA');

      expect(etherfuse.submitWithdrawal).not.toHaveBeenCalled();
      expect(sent.status).toBe('processing');
    });

    it('renovar faz nova cotação, novo pedido e novo envio a assinar', async () => {
      const { service, prisma, etherfuse, ramp } = createHarness();
      prisma.offrampTransaction.findFirst
        .mockResolvedValueOnce(withdrawal())
        .mockResolvedValueOnce(
          withdrawal({
            blindpayQuoteId: 'ord_2',
            unsignedDelegationXdr: 'NOVA',
            amountBrl: D(34900),
          }),
        );
      etherfuse.quoteWithdrawal.mockResolvedValue({
        ...PROVIDER_QUOTE,
        quoteRef: 'ord_2',
        usdCents: 2000,
        fiatMinor: 34900,
      });
      etherfuse.prepareWithdrawal.mockResolvedValue({
        delegationXdr: 'NOVA',
        trustlineXdr: null,
      });

      const refreshed = await service.refreshWithdrawal('u1', 'saq_1');

      expect(etherfuse.quoteWithdrawal).toHaveBeenCalledWith({
        bankAccountRef: 'ef_bank',
        usdCents: 2000,
        walletRef: 'ef_wallet',
        customerRef: 'org_1',
      });
      expect(prisma.offrampTransaction.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'saq_1',
          status: RampStatus.DELEGATION_NEEDED,
          signedDelegationHash: null,
        },
        data: {
          blindpayQuoteId: 'ord_2',
          unsignedDelegationXdr: 'NOVA',
          amountBrl: 34900,
        },
      });
      expect(ramp.refreshOfframpDelegation).not.toHaveBeenCalled();
      expect(refreshed).toMatchObject({
        fiatAmount: '349.00',
        signing: { delegationXdr: 'NOVA', trustlineXdr: null },
      });
    });

    describe('avisos de pedido', () => {
      const ORDER = {
        id: 'ord_1',
        organizationId: 'org_1',
        status: 'canceled',
        source: { amount: '200', asset: 'MXN' },
        fundingInstructions: null,
      };

      it('depósito cancelado vira "pagamento não chegou", com o aviso na trilha', async () => {
        const { service, prisma, transitions } = createHarness();
        const deposit = {
          id: 'dep_1',
          userId: 'u1',
          status: RampStatus.AWAITING_PAYMENT,
          paymentInstructions: SPEI,
        };
        prisma.onrampTransaction.findUnique.mockResolvedValue(deposit);

        await service.applyEtherfuseOrder(ORDER as any, 'evt_1');

        expect(prisma.onrampTransaction.findUnique).toHaveBeenCalledWith({
          where: { etherfuseOrderId: 'ord_1' },
        });
        expect(transitions.deposit).toHaveBeenCalledWith(deposit, {
          status: RampStatus.FAILED,
          source: RampEventSource.WEBHOOK,
          failureCode: 'PAYMENT_NOT_RECEIVED',
          webhookEventId: 'evt_1',
        });
      });

      it('depósito entregue como saldo a resgatar segue processando e avisa o time uma vez', async () => {
        const warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
        const { service, prisma, transitions } = createHarness();
        const deposit = {
          id: 'dep_9',
          userId: 'u1',
          status: RampStatus.PROCESSING,
          paymentInstructions: SPEI,
        };
        prisma.onrampTransaction.findUnique.mockResolvedValue(deposit);
        const claimable = { ...ORDER, status: 'claimable' } as any;

        await service.applyEtherfuseOrder(claimable, 'evt_4');
        await service.applyEtherfuseOrder(claimable, 'evt_5');

        expect(transitions.deposit).toHaveBeenCalledWith(deposit, {
          status: RampStatus.PROCESSING,
          source: RampEventSource.WEBHOOK,
          failureCode: null,
          webhookEventId: 'evt_4',
        });
        const avisos = warn.mock.calls.filter((c) =>
          String(c[0]).includes('dep_9 entregue como saldo a resgatar'),
        );
        expect(avisos).toHaveLength(1);
        warn.mockRestore();
      });

      it('saque enviado segue o pedido', async () => {
        const { service, prisma, transitions } = createHarness();
        const sent = withdrawal({
          status: RampStatus.PROCESSING,
          etherfuseOrderId: 'ord_1',
        });
        prisma.offrampTransaction.findUnique.mockResolvedValue(sent);

        await service.applyEtherfuseOrder(
          { ...ORDER, status: 'completed' } as any,
          'evt_2',
        );

        expect(transitions.withdrawal).toHaveBeenCalledWith(sent, {
          status: RampStatus.COMPLETED,
          source: RampEventSource.WEBHOOK,
          failureCode: null,
          webhookEventId: 'evt_2',
        });
      });

      it('pedido sem transação enviada (saque ainda sem assinatura) não muda nada', async () => {
        const { service, transitions } = createHarness();

        await service.applyEtherfuseOrder(
          { ...ORDER, status: 'created' } as any,
          'evt_3',
        );

        expect(transitions.deposit).not.toHaveBeenCalled();
        expect(transitions.withdrawal).not.toHaveBeenCalled();
      });
    });

    it('conciliação consulta o pedido pelo cliente da Etherfuse', async () => {
      const { service, etherfuse, transitions } = createHarness();
      const sent = withdrawal({
        status: RampStatus.PROCESSING,
        etherfuseOrderId: 'ord_1',
      });
      etherfuse.getWithdrawal.mockResolvedValue({
        status: RampStatus.REFUNDED,
        estimatedArrival: null,
        failureCode: 'PROVIDER_FAILED',
      });

      await service.reconcileWithdrawal(sent as any);

      expect(etherfuse.getWithdrawal).toHaveBeenCalledWith({
        withdrawalRef: 'ord_1',
        customerRef: 'org_1',
      });
      expect(transitions.withdrawal).toHaveBeenCalledWith(sent, {
        status: RampStatus.REFUNDED,
        source: RampEventSource.RECONCILIATION,
        failureCode: 'PROVIDER_FAILED',
      });
    });
  });
});
