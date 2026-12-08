import { BadRequestException, UnauthorizedException } from '@nestjs/common';

// Mesmo stand-in de ramp.controller.spec.ts: o SDK da Privy puxa `jose` em
// ESM, que o Jest não lê, e nada aqui usa o client real.
jest.mock('@privy-io/node', () => ({
  InvalidAuthTokenError: class InvalidAuthTokenError extends Error {},
  PrivyClient: class PrivyClient {},
}));

import { etherfuseSignature } from '../etherfuse-api/etherfuse-webhook-signature';
import { EtherfuseController } from './etherfuse.controller';

const SECRETS: Record<string, string> = {
  ETHERFUSE_WEBHOOK_SECRET_ORDER: 'c2VncmVkby1kby1wZWRpZG8=',
  ETHERFUSE_WEBHOOK_SECRET_KYC: 'c2VncmVkby1kby1jYWRhc3Rybw==',
  ETHERFUSE_WEBHOOK_SECRET_PAYMENT_ACCOUNT: 'c2VncmVkby1kYS1jb250YQ==',
};

function createController(config: Record<string, string> = SECRETS) {
  const kyc = {
    onKycUpdated: jest.fn().mockResolvedValue(undefined),
    onPaymentAccountUpdated: jest.fn(),
    launchPage: jest.fn(),
  };
  const orders = { applyEtherfuseOrder: jest.fn() };
  const webhookEvents = {
    claim: jest.fn().mockResolvedValue({ id: 'rwe_1' }),
    markProcessed: jest.fn(),
  };
  const cfg = { get: jest.fn((key: string) => config[key]) };
  const controller = new EtherfuseController(
    kyc as any,
    orders as any,
    webhookEvents as any,
    cfg as any,
    {} as any,
    {} as any,
  );
  return { controller, kyc, orders, webhookEvents };
}

function event(
  type: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    event: type,
    eventId: 'evt_1',
    occurredAt: new Date().toISOString(),
    ...extra,
  };
}

const SECRET_OF: Record<string, string> = {
  orderUpdated: SECRETS.ETHERFUSE_WEBHOOK_SECRET_ORDER,
  kycUpdated: SECRETS.ETHERFUSE_WEBHOOK_SECRET_KYC,
  paymentAccountUpdated: SECRETS.ETHERFUSE_WEBHOOK_SECRET_PAYMENT_ACCOUNT,
};

const signed = (body: Record<string, unknown>) =>
  etherfuseSignature(body, SECRET_OF[body.event as string]);

describe('EtherfuseController — avisos', () => {
  it('pedido: aplica pela regra dos avisos e marca o aviso como tratado', async () => {
    const { controller, orders, webhookEvents } = createController();
    const order = { id: 'ord_1', status: 'completed' };
    const body = event('orderUpdated', { order });

    await expect(controller.webhook(signed(body), body)).resolves.toEqual({
      received: true,
    });

    expect(webhookEvents.claim).toHaveBeenCalledWith(
      'etherfuse',
      'evt_1',
      'orderUpdated',
      'ord_1',
    );
    expect(orders.applyEtherfuseOrder).toHaveBeenCalledWith(order, 'rwe_1');
    expect(webhookEvents.markProcessed).toHaveBeenCalledWith({ id: 'rwe_1' });
  });

  it('cadastro e conta vão ao cadastro da Etherfuse', async () => {
    const { controller, kyc } = createController();
    const kycBody = event('kycUpdated', { organizationId: 'org_1', kyc: {} });
    const account = { id: 'pa_1', status: 'ready' };
    const accountBody = event('paymentAccountUpdated', {
      eventId: 'evt_2',
      organizationId: 'org_1',
      paymentAccount: account,
    });

    await controller.webhook(signed(kycBody), kycBody);
    await controller.webhook(signed(accountBody), accountBody);

    expect(kyc.onKycUpdated).toHaveBeenCalledWith('org_1');
    expect(kyc.onPaymentAccountUpdated).toHaveBeenCalledWith('org_1', account);
  });

  it('cadastro: responde sem esperar o envio, e a falha fica no log', async () => {
    const { controller, kyc, webhookEvents } = createController();
    let fail: (err: Error) => void = () => undefined;
    kyc.onKycUpdated.mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const body = event('kycUpdated', { organizationId: 'org_1' });

    await expect(controller.webhook(signed(body), body)).resolves.toEqual({
      received: true,
    });
    expect(webhookEvents.markProcessed).toHaveBeenCalled();
    fail(new Error('Etherfuse fora do ar'));
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('cada tipo confere com o seu segredo', async () => {
    const { controller, webhookEvents } = createController();
    const body = event('kycUpdated', { organizationId: 'org_1' });
    const withOrderSecret = etherfuseSignature(
      body,
      SECRETS.ETHERFUSE_WEBHOOK_SECRET_ORDER,
    );

    await expect(controller.webhook(withOrderSecret, body)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(webhookEvents.claim).not.toHaveBeenCalled();
  });

  it('assinatura errada, tipo desconhecido ou segredo não configurado: 401', async () => {
    const { controller, webhookEvents } = createController();
    const body = event('orderUpdated', { order: { id: 'ord_1' } });
    const unknown = event('kybUpdated');

    await expect(controller.webhook('sha256=00', body)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      controller.webhook(etherfuseSignature(unknown, 'x'), unknown),
    ).rejects.toThrow(UnauthorizedException);

    const { controller: semSegredo } = createController({});
    await expect(semSegredo.webhook(signed(body), body)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(webhookEvents.claim).not.toHaveBeenCalled();
  });

  it('aviso de mais de 1 hora ou do futuro: 400, para a Etherfuse não tentar de novo', async () => {
    const { controller, webhookEvents } = createController();
    const old = event('orderUpdated', {
      occurredAt: new Date(Date.now() - 61 * 60_000).toISOString(),
      order: { id: 'ord_1' },
    });
    const future = event('orderUpdated', {
      occurredAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      order: { id: 'ord_1' },
    });
    const noDate = event('orderUpdated', {
      occurredAt: 'ontem',
      order: { id: 'ord_1' },
    });

    for (const body of [old, future, noDate]) {
      await expect(controller.webhook(signed(body), body)).rejects.toThrow(
        BadRequestException,
      );
    }
    expect(webhookEvents.claim).not.toHaveBeenCalled();
  });

  it('sem id do aviso: 400', async () => {
    const { controller } = createController();
    const body = event('orderUpdated', { eventId: '', order: { id: 'ord_1' } });

    await expect(controller.webhook(signed(body), body)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('aviso repetido é ignorado', async () => {
    const { controller, orders, webhookEvents } = createController();
    webhookEvents.claim.mockResolvedValue(null);
    const body = event('orderUpdated', { order: { id: 'ord_1' } });

    await expect(controller.webhook(signed(body), body)).resolves.toEqual({
      received: true,
    });
    expect(orders.applyEtherfuseOrder).not.toHaveBeenCalled();
    expect(webhookEvents.markProcessed).not.toHaveBeenCalled();
  });
});

describe('EtherfuseController — página da selfie', () => {
  function response() {
    const res = {
      status: jest.fn(() => res),
      set: jest.fn(() => res),
      send: jest.fn(() => res),
    };
    return res;
  }

  it('endereço válido: a página, sem cache e com a origem para a Etherfuse', async () => {
    const { controller, kyc } = createController();
    kyc.launchPage.mockResolvedValue('<html>formulário</html>');
    const res = response();

    await controller.launch('ticket', res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      }),
    );
    expect(res.send).toHaveBeenCalledWith('<html>formulário</html>');
  });

  it('vencido ou já usado: 404 com o aviso para voltar ao app', async () => {
    const { controller, kyc } = createController();
    kyc.launchPage.mockResolvedValue(null);
    const res = response();

    await controller.launch('ticket', res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(String((res.send.mock.calls[0] as unknown[])[0])).toContain(
      'Volte ao PigFi',
    );
  });
});
