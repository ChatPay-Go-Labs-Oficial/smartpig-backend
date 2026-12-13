import { UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'crypto';

// Mesmo stand-in de notifications.controller.spec.ts: o SDK da Privy puxa
// `jose` em ESM, que o Jest não consegue ler, e nada aqui usa o client real.
jest.mock('@privy-io/node', () => ({
  InvalidAuthTokenError: class InvalidAuthTokenError extends Error {},
  PrivyClient: class PrivyClient {},
}));

import { RampController } from './ramp.controller';

// Segredo no formato da Svix: prefixo + bytes em base64.
const SECRET = `whsec_${Buffer.from('segredo-de-teste').toString('base64')}`;

function sign(id: string, timestamp: string, body: string, secret = SECRET) {
  const key = Buffer.from(secret.split('_')[1], 'base64');
  const signature = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64');
  return `v1,${signature}`;
}

function harness(env: Record<string, string | undefined> = {}) {
  const rampService = {
    handlePayinWebhook: jest.fn().mockResolvedValue(undefined),
    handlePayoutWebhook: jest.fn().mockResolvedValue(undefined),
  };
  const kycService = {
    applyWebhookStatus: jest.fn().mockResolvedValue(undefined),
  };
  const config = {
    get: jest.fn((key: string) =>
      key in env
        ? env[key]
        : key === 'BLINDPAY_WEBHOOK_SECRET'
          ? SECRET
          : undefined,
    ),
  };
  const webhookEvents = {
    claim: jest.fn().mockResolvedValue({ id: 'wh_1' }),
    markProcessed: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new RampController(
    rampService as any,
    kycService as any,
    {} as any,
    {} as any,
    config as any,
    {} as any,
    {} as any,
    webhookEvents as any,
  );

  async function deliver(
    body: Record<string, unknown>,
    headers: { id?: string; timestamp?: string; signature?: string } = {},
  ) {
    const raw = JSON.stringify(body);
    const id = headers.id ?? 'msg_1';
    const timestamp =
      headers.timestamp ?? String(Math.floor(Date.now() / 1000));
    const signature = headers.signature ?? sign(id, timestamp, raw);
    return controller.handleBlindPayWebhook(
      { rawBody: Buffer.from(raw) } as any,
      id,
      timestamp,
      signature,
      body,
    );
  }

  return { controller, rampService, kycService, webhookEvents, deliver };
}

const PAYOUT_FAILED = {
  webhook_event: 'payout.update',
  id: 'po_1',
  status: 'failed',
  tracking_payment: { step: 'on_hold', provider_status: 'failed' },
};

describe('RampController — avisos da BlindPay', () => {
  it('aviso assinado é registrado, processado e marcado', async () => {
    const { rampService, webhookEvents, deliver } = harness();

    await expect(deliver(PAYOUT_FAILED)).resolves.toEqual({ received: true });

    expect(webhookEvents.claim).toHaveBeenCalledWith(
      'blindpay',
      'msg_1',
      'payout.update',
      'po_1',
    );
    expect(rampService.handlePayoutWebhook).toHaveBeenCalledWith(
      'po_1',
      'failed',
      { paymentProviderStatus: 'failed', webhookEventId: 'wh_1' },
    );
    expect(webhookEvents.markProcessed).toHaveBeenCalledWith({ id: 'wh_1' });
  });

  it('depósito leva a etapa do pagamento e o aviso', async () => {
    const { rampService, deliver } = harness();

    await deliver({
      webhook_event: 'payin.complete',
      id: 'pi_1',
      status: 'completed',
      tracking_payment: { step: 'completed' },
    });

    expect(rampService.handlePayinWebhook).toHaveBeenCalledWith(
      'pi_1',
      'completed',
      'completed',
      'wh_1',
    );
  });

  it('aviso repetido responde "recebido" e não processa', async () => {
    const { rampService, webhookEvents, deliver } = harness();
    webhookEvents.claim.mockResolvedValue(null);

    await expect(deliver(PAYOUT_FAILED)).resolves.toEqual({ received: true });

    expect(rampService.handlePayoutWebhook).not.toHaveBeenCalled();
    expect(webhookEvents.markProcessed).not.toHaveBeenCalled();
  });

  it('cadastro também passa pelo registro de avisos', async () => {
    const { kycService, webhookEvents, deliver } = harness();
    webhookEvents.claim.mockResolvedValue(null);

    await deliver({
      webhook_event: 'customer.update',
      id: 're_1',
      kyc_status: 'approved',
    });

    expect(kycService.applyWebhookStatus).not.toHaveBeenCalled();
  });

  it('cadastro: a situação é lida na BlindPay, pelo id do aviso', async () => {
    const { kycService, webhookEvents, deliver } = harness();

    await deliver({
      webhook_event: 'customer.update',
      id: 're_1',
      kyc_status: 'verifying',
    });

    expect(kycService.applyWebhookStatus).toHaveBeenCalledWith('re_1');
    expect(webhookEvents.markProcessed).toHaveBeenCalled();
  });

  it('cadastro sem leitura na BlindPay não marca o aviso como processado', async () => {
    const { kycService, webhookEvents, deliver } = harness();
    kycService.applyWebhookStatus.mockRejectedValue(new Error('timeout'));

    await expect(
      deliver({ webhook_event: 'customer.update', id: 're_1' }),
    ).rejects.toThrow('timeout');
    expect(webhookEvents.markProcessed).not.toHaveBeenCalled();
  });

  it('falha no meio não marca o aviso como processado', async () => {
    const { rampService, webhookEvents, deliver } = harness();
    rampService.handlePayoutWebhook.mockRejectedValue(new Error('banco fora'));

    await expect(deliver(PAYOUT_FAILED)).rejects.toThrow('banco fora');

    // A BlindPay entrega de novo, e o aviso volta a ser processado.
    expect(webhookEvents.markProcessed).not.toHaveBeenCalled();
  });

  it('assinatura errada é recusada antes de registrar', async () => {
    const { rampService, webhookEvents, deliver } = harness();
    const other = `whsec_${Buffer.from('outro-segredo').toString('base64')}`;
    const ts = String(Math.floor(Date.now() / 1000));

    await expect(
      deliver(PAYOUT_FAILED, {
        timestamp: ts,
        signature: sign('msg_1', ts, JSON.stringify(PAYOUT_FAILED), other),
      }),
    ).rejects.toThrow(UnauthorizedException);

    expect(webhookEvents.claim).not.toHaveBeenCalled();
    expect(rampService.handlePayoutWebhook).not.toHaveBeenCalled();
  });

  it('corpo alterado depois de assinado é recusado', async () => {
    const { controller, rampService } = harness();
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = sign('msg_1', ts, JSON.stringify(PAYOUT_FAILED));
    const changed = { ...PAYOUT_FAILED, status: 'completed' };

    await expect(
      controller.handleBlindPayWebhook(
        { rawBody: Buffer.from(JSON.stringify(changed)) } as any,
        'msg_1',
        ts,
        signature,
        changed,
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(rampService.handlePayoutWebhook).not.toHaveBeenCalled();
  });

  it('sem os cabeçalhos da assinatura é recusado', async () => {
    const { controller, webhookEvents } = harness();

    await expect(
      controller.handleBlindPayWebhook(
        { rawBody: Buffer.from('{}') } as any,
        undefined as any,
        undefined as any,
        undefined as any,
        {},
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(webhookEvents.claim).not.toHaveBeenCalled();
  });

  it('aviso de mais de 5 minutos atrás é recusado', async () => {
    const { deliver } = harness();
    const old = String(Math.floor(Date.now() / 1000) - 6 * 60);

    await expect(deliver(PAYOUT_FAILED, { timestamp: old })).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('em produção, sem o segredo, recusa tudo', async () => {
    const { deliver, webhookEvents } = harness({
      BLINDPAY_WEBHOOK_SECRET: undefined,
      NODE_ENV: 'production',
    });

    await expect(deliver(PAYOUT_FAILED)).rejects.toThrow(UnauthorizedException);
    expect(webhookEvents.claim).not.toHaveBeenCalled();
  });
});

describe('RampController — itens do cadastro', () => {
  function kycHarness() {
    const kycService = {
      analyzeFile: jest.fn().mockResolvedValue({ quality: 'good' }),
    };
    // O link da foto passa pela interface de provedor.
    const kycSituations = {
      fileLink: jest.fn().mockResolvedValue({
        url: 'https://signed/selfie.jpg',
        expiresAt: '2026-12-08T13:00:00.000Z',
      }),
    };
    const accountOwner = {
      assertOwnership: jest.fn().mockResolvedValue('user_1'),
    };
    const privyAuthService = {
      getStellarWalletAddresses: jest.fn().mockResolvedValue(['GABC']),
    };
    const controller = new RampController(
      {} as any,
      kycService as any,
      kycSituations as any,
      {} as any,
      { get: jest.fn() } as any,
      accountOwner as any,
      privyAuthService as any,
      {} as any,
    );
    return { controller, kycService, kycSituations, accountOwner };
  }

  const file = (overrides: Partial<Express.Multer.File> = {}) =>
    ({
      buffer: Buffer.from('foto'),
      size: 4,
      originalname: 'frente.jpg',
      mimetype: 'image/jpeg',
      ...overrides,
    }) as Express.Multer.File;

  it('pré-análise repassa a foto e o tipo', async () => {
    const { controller, kycService } = kycHarness();
    const photo = file();

    await expect(
      controller.analyzeKycFile(photo, { kind: 'document' }),
    ).resolves.toEqual({ quality: 'good' });
    expect(kycService.analyzeFile).toHaveBeenCalledWith(photo, 'document');
  });

  it('pré-análise recusa arquivo ausente, grande ou de outro tipo', () => {
    const { controller, kycService } = kycHarness();
    const code = (f: Express.Multer.File | undefined) => {
      try {
        void controller.analyzeKycFile(f as any, { kind: 'selfie' });
        return null;
      } catch (err) {
        return (err as { response: { code: string } }).response.code;
      }
    };

    expect(code(undefined)).toBe('UPLOAD_MISSING_FILE');
    expect(code(file({ size: 3 * 1024 * 1024 + 1 }))).toBe('UPLOAD_TOO_LARGE');
    expect(code(file({ mimetype: 'image/gif' }))).toBe('UPLOAD_BAD_TYPE');
    expect(kycService.analyzeFile).not.toHaveBeenCalled();
  });

  it('link da foto: só do cadastro de quem pede', async () => {
    const { controller, kycSituations, accountOwner } = kycHarness();

    await expect(
      controller.getKycFileLink('selfie', 'user_1', { id: 'privy_1' }),
    ).resolves.toEqual({
      url: 'https://signed/selfie.jpg',
      expiresAt: '2026-12-08T13:00:00.000Z',
    });
    expect(accountOwner.assertOwnership).toHaveBeenCalledWith(
      ['GABC'],
      'user_1',
    );
    expect(kycSituations.fileLink).toHaveBeenCalledWith(
      'user_1',
      'selfie',
      undefined,
    );
  });

  it('link da foto: com o país, do cadastro daquele país', async () => {
    const { controller, kycSituations } = kycHarness();

    await controller.getKycFileLink(
      'selfie',
      'user_1',
      { id: 'privy_1' },
      'MX',
    );

    expect(kycSituations.fileLink).toHaveBeenCalledWith(
      'user_1',
      'selfie',
      'MX',
    );
  });

  it('link da foto: item fora da lista é recusado antes de tudo', async () => {
    const { controller, kycSituations, accountOwner } = kycHarness();

    await expect(
      controller.getKycFileLink('../../etc', 'user_1', { id: 'privy_1' }),
    ).rejects.toMatchObject({ response: { code: 'KYC_FILE_BAD_ITEM' } });
    expect(accountOwner.assertOwnership).not.toHaveBeenCalled();
    expect(kycSituations.fileLink).not.toHaveBeenCalled();
  });
});
