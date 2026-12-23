import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { BlindPayService } from './blindpay.service';

const INSTANCE = 'inst-1';
const RECEIVER = 'cus-42';

function createService() {
  const values: Record<string, string> = {
    BLINDPAY_API_KEY: 'key',
    BLINDPAY_INSTANCE_ID: INSTANCE,
  };
  const config = {
    get: jest.fn((key: string, fallback?: unknown) =>
      key in values ? values[key] : fallback,
    ),
    getOrThrow: jest.fn((key: string) => {
      if (!(key in values)) throw new Error(`Missing ${key}`);
      return values[key];
    }),
  } as unknown as ConfigService;

  const service = new BlindPayService(config);
  service.onModuleInit();

  const http = (
    service as unknown as {
      http: { delete: unknown; post: unknown; get: unknown };
    }
  ).http;
  return { service, http };
}

/** Shaped like the axios error the service inspects. */
function httpError(status: number, code?: string) {
  return {
    isAxiosError: true,
    response: { status, data: { message: 'nope', ...(code ? { code } : {}) } },
  };
}

describe('BlindPayService.deleteCustomer', () => {
  it('deletes the customer under the configured instance', async () => {
    const { service, http } = createService();
    http.delete = jest.fn().mockResolvedValue({ data: null });

    await service.deleteCustomer(RECEIVER);

    expect(http.delete).toHaveBeenCalledWith(
      `/instances/${INSTANCE}/customers/${RECEIVER}`,
    );
  });

  it('treats 404 as success, because the customer being gone is the goal', async () => {
    // The cleanup job retries this step. Failing on 404 would make it retry
    // forever over something already done.
    const { service, http } = createService();
    http.delete = jest.fn().mockRejectedValue(httpError(404));

    await expect(service.deleteCustomer(RECEIVER)).resolves.toBeUndefined();
  });

  it('propagates any other failure, so the caller can retry later', async () => {
    const { service, http } = createService();
    http.delete = jest.fn().mockRejectedValue(httpError(500));
    http.get = jest.fn().mockResolvedValue({ data: { id: RECEIVER } });

    await expect(service.deleteCustomer(RECEIVER)).rejects.toBeDefined();
    expect(http.get).toHaveBeenCalledWith(
      `/instances/${INSTANCE}/customers/${RECEIVER}`,
    );
  });

  it('treats a failed delete as success when the customer no longer exists', async () => {
    // O sandbox responde 500 ao DELETE de um cliente já apagado, e 400
    // CUSTOMERS_NOT_FOUND à consulta (08/12/2026).
    const { service, http } = createService();
    http.delete = jest.fn().mockRejectedValue(httpError(500));
    http.get = jest
      .fn()
      .mockRejectedValue(httpError(400, 'CUSTOMERS_NOT_FOUND'));

    await expect(service.deleteCustomer(RECEIVER)).resolves.toBeUndefined();
  });

  it('also when the lookup answers 404', async () => {
    const { service, http } = createService();
    http.delete = jest.fn().mockRejectedValue(httpError(500));
    http.get = jest.fn().mockRejectedValue(httpError(404));

    await expect(service.deleteCustomer(RECEIVER)).resolves.toBeUndefined();
  });

  it('keeps the failure when the lookup fails for another reason', async () => {
    const { service, http } = createService();
    http.delete = jest.fn().mockRejectedValue(httpError(500));
    http.get = jest.fn().mockRejectedValue(httpError(400, 'OTHER'));

    await expect(service.deleteCustomer(RECEIVER)).rejects.toBeDefined();
  });
});

describe('BlindPayService.createBlockchainWallet', () => {
  it('does not silently declare self-custody when the caller sends no answers', async () => {
    const { service, http } = createService();
    http.post = jest.fn().mockResolvedValue({ data: { id: 'bw_1' } });

    await service.createBlockchainWallet(RECEIVER, {
      name: 'Stellar wallet for Maria',
      network: 'stellar_testnet',
      address: 'GABC',
    });

    expect(http.post).toHaveBeenCalledWith(
      `/instances/${INSTANCE}/customers/${RECEIVER}/blockchain-wallets`,
      {
        name: 'Stellar wallet for Maria',
        network: 'stellar_testnet',
        is_account_abstraction: true,
        address: 'GABC',
      },
    );
  });

  it('lets the caller override the declaration', async () => {
    const { service, http } = createService();
    http.post = jest.fn().mockResolvedValue({ data: { id: 'bw_1' } });

    await service.createBlockchainWallet(RECEIVER, {
      name: 'Custodied wallet',
      network: 'stellar',
      address: 'GABC',
      is_self_custody: false,
    });

    expect(http.post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ is_self_custody: false }),
    );
  });
});

describe('BlindPayService.assertWalletDeclaration', () => {
  const wallet = {
    id: 'bw_1',
    name: 'Stellar wallet',
    network: 'stellar_testnet',
    address: 'GABC',
    is_account_abstraction: true,
    is_self_custody: true,
    owner_type: 'self_custody',
    payin_purpose: 'transfer_between_own_accounts',
    payout_purpose: 'investment_in_virtual_assets',
  };
  it('accepts the documented response from the exact customer URL with or without a known wallet ID', async () => {
    const { service, http } = createService();
    http.get = jest.fn().mockResolvedValue({ data: [wallet] });
    // Payin uses its persisted provider wallet ID; payout uses its sender address.
    await expect(
      service.assertWalletDeclaration(
        RECEIVER,
        'GABC',
        'stellar_testnet',
        'bw_1',
      ),
    ).resolves.toBeUndefined();
    await expect(
      service.assertWalletDeclaration(RECEIVER, 'GABC', 'stellar_testnet'),
    ).resolves.toBeUndefined();
    expect(http.get).toHaveBeenCalledTimes(2);
    expect(http.get).toHaveBeenCalledWith(
      `/instances/${INSTANCE}/customers/${RECEIVER}/blockchain-wallets`,
    );
  });
  it.each([
    { customer_id: 'different-customer' },
    { receiver_id: 'different-customer' },
    { customer_id: RECEIVER, receiver_id: 'different-customer' },
    { address: 'GOTHER' },
    { network: 'stellar' },
    { id: 'bw_other' },
    { payin_purpose: null },
    { payout_purpose: null },
  ])('rejects unsafe customer-scoped response %j', async (changes) => {
    const { service, http } = createService();
    http.get = jest
      .fn()
      .mockResolvedValue({ data: [{ ...wallet, ...changes }] });
    await expect(
      service.assertWalletDeclaration(
        RECEIVER,
        'GABC',
        'stellar_testnet',
        'bw_1',
      ),
    ).rejects.toMatchObject({
      response: { code: 'BLINDPAY_WALLET_DECLARATION_REQUIRED' },
    });
  });
});

describe('BlindPayService.analyzeFile', () => {
  afterEach(() => jest.restoreAllMocks());

  it('manda o arquivo e o tipo para a pré-análise da instância', async () => {
    const { service } = createService();
    const post = jest.spyOn(axios, 'post').mockResolvedValue({
      data: { approval_rate: 'high', description: 'ok' },
    });

    const result = await service.analyzeFile(
      Buffer.from('foto'),
      'frente.jpg',
      'image/jpeg',
      'identity_document',
    );

    expect(result).toEqual({ approval_rate: 'high', description: 'ok' });
    const [url, form, options] = post.mock.calls[0] as [
      string,
      { getBuffer: () => Buffer },
      { headers: Record<string, string>; timeout: number },
    ];
    expect(url).toBe(
      `https://api.blindpay.com/v1/upload/analyze?instance_id=${INSTANCE}`,
    );
    const body = form.getBuffer().toString();
    expect(body).toContain('name="type"');
    expect(body).toContain('identity_document');
    expect(body).toContain('filename="frente.jpg"');
    expect(options.headers.Authorization).toBe('Bearer key');
  });

  it('erro da BlindPay sobe para quem chamou', async () => {
    const { service } = createService();
    jest.spyOn(axios, 'post').mockRejectedValue(httpError(422));

    await expect(
      service.analyzeFile(Buffer.from('x'), 'a.jpg', 'image/jpeg', 'selfie'),
    ).rejects.toBeDefined();
  });
});

describe('BlindPayService.presignFile', () => {
  it('pede o link temporário do arquivo na instância', async () => {
    const { service, http } = createService();
    http.post = jest.fn().mockResolvedValue({
      data: { file_url: 'https://signed', expires_at: '2026-12-08T13:00:00Z' },
    });

    await expect(
      service.presignFile('https://files.blindpay/front.jpg'),
    ).resolves.toEqual({
      file_url: 'https://signed',
      expires_at: '2026-12-08T13:00:00Z',
    });
    expect(http.post).toHaveBeenCalledWith(
      '/presign',
      { file_url: 'https://files.blindpay/front.jpg' },
      { params: { instance_id: INSTANCE } },
    );
  });
});

describe('BlindPayService: saques e depósitos de um cliente', () => {
  it('lista os saques pelo cliente, uma página de 100', async () => {
    const { service, http } = createService();
    http.get = jest
      .fn()
      .mockResolvedValue({ data: { data: [{ id: 'po_1' }], pagination: {} } });

    await expect(service.listPayouts(RECEIVER)).resolves.toEqual([
      { id: 'po_1' },
    ]);
    expect(http.get).toHaveBeenCalledWith(`/instances/${INSTANCE}/payouts`, {
      params: { customer_id: RECEIVER, limit: 100 },
    });
  });

  it('lista os depósitos pelo cliente; sem página, lista vazia', async () => {
    const { service, http } = createService();
    http.get = jest.fn().mockResolvedValue({ data: {} });

    await expect(service.listPayins(RECEIVER)).resolves.toEqual([]);
    expect(http.get).toHaveBeenCalledWith(`/instances/${INSTANCE}/payins`, {
      params: { customer_id: RECEIVER, limit: 100 },
    });
  });
});
