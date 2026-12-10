import { BadRequestException } from '@nestjs/common';
import { AdminActionOutcome, Prisma } from '@prisma/client';
import { adminActionContext } from './admin-audit.context';
import {
  AdminAuditService,
  MAX_BODY_CHARS,
  toJsonBody,
} from './admin-audit.service';

function harness() {
  const prisma = {
    adminAction: {
      create: jest.fn().mockResolvedValue({ id: 'act_1' }),
      update: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  return { service: new AdminAuditService(prisma as any), prisma };
}

describe('AdminAuditService', () => {
  it('grava o começo com quem, rota, alvo e pedido', async () => {
    const { service, prisma } = harness();

    const id = await service.start({
      actor: 'Matheus',
      method: 'PATCH',
      route: '/admin/ramp/capabilities/:country/:direction/:provider',
      params: { country: 'MX', direction: 'deposit', provider: 'blindpay' },
      body: { availability: 'DISABLED' },
    });

    expect(id).toBe('act_1');
    expect(prisma.adminAction.create).toHaveBeenCalledWith({
      data: {
        actor: 'Matheus',
        method: 'PATCH',
        route: '/admin/ramp/capabilities/:country/:direction/:provider',
        target: 'MX/deposit/blindpay',
        params: { country: 'MX', direction: 'deposit', provider: 'blindpay' },
        body: { availability: 'DISABLED' },
      },
      select: { id: true },
    });
  });

  it('rota sem parâmetros e sem corpo: alvo e pedido vazios', async () => {
    const { service, prisma } = harness();

    await service.start({
      actor: 'Maycon',
      method: 'POST',
      route: '/vaults/sync',
      params: {},
      body: {},
    });

    const data = prisma.adminAction.create.mock.calls[0][0].data;
    expect(data.target).toBeNull();
    expect(data.params).toBe(Prisma.DbNull);
    expect(data.body).toBe(Prisma.DbNull);
  });

  it('o fim guarda o resultado e o antes e o depois', async () => {
    const { service, prisma } = harness();

    await service.finish({
      actionId: 'act_1',
      before: { availability: 'ENABLED', minUsd: new Prisma.Decimal(10) },
      after: { availability: 'DISABLED', minUsd: new Prisma.Decimal(10) },
    });

    expect(prisma.adminAction.update).toHaveBeenCalledWith({
      where: { id: 'act_1' },
      data: {
        outcome: AdminActionOutcome.OK,
        finishedAt: expect.any(Date),
        before: { availability: 'ENABLED', minUsd: '10' },
        after: { availability: 'DISABLED', minUsd: '10' },
      },
    });
  });

  it('o fim de uma ação recusada guarda o erro', async () => {
    const { service, prisma } = harness();

    await service.finish(
      { actionId: 'act_1' },
      new BadRequestException({
        statusCode: 400,
        code: 'RAMP_ROUTE_UNKNOWN_USERS',
        message: 'Conta desconhecida',
      }),
    );

    expect(prisma.adminAction.update.mock.calls[0][0].data).toEqual({
      outcome: AdminActionOutcome.ERROR,
      finishedAt: expect.any(Date),
      errorStatus: 400,
      errorCode: 'RAMP_ROUTE_UNKNOWN_USERS',
      errorMessage: 'Conta desconhecida',
    });
  });

  it('erro inesperado entra como 500', async () => {
    const { service, prisma } = harness();

    await service.finish({ actionId: 'act_1' }, new Error('banco caiu'));

    expect(prisma.adminAction.update.mock.calls[0][0].data).toMatchObject({
      outcome: AdminActionOutcome.ERROR,
      errorStatus: 500,
      errorCode: null,
      errorMessage: 'banco caiu',
    });
  });

  it('falha ao gravar o fim não derruba a ação, que já aconteceu', async () => {
    const { service, prisma } = harness();
    prisma.adminAction.update.mockRejectedValue(new Error('sem banco'));

    await expect(
      service.finish({ actionId: 'act_1' }),
    ).resolves.toBeUndefined();
  });

  it('antes e depois só existem dentro de uma ação de administração', () => {
    const { service } = harness();
    // Fora de uma ação: não faz nada e não lança.
    service.recordChange({ a: 1 }, { a: 2 });
    expect(service.currentActionId()).toBeNull();

    const store = { actionId: 'act_9' };
    adminActionContext.run(store, () => {
      service.recordChange({ a: 1 }, { a: 2 });
      expect(service.currentActionId()).toBe('act_9');
    });
    expect(store).toEqual({
      actionId: 'act_9',
      before: { a: 1 },
      after: { a: 2 },
    });
  });

  it('leitura filtra por rota, alvo, quem e período', async () => {
    const { service, prisma } = harness();

    await service.list({
      route: '/admin/vaults',
      target: 'vault-1',
      actor: 'mat',
      since: '2026-12-01T00:00:00Z',
      until: '2026-12-09T23:59:59Z',
      limit: 10,
    });

    expect(prisma.adminAction.findMany).toHaveBeenCalledWith({
      where: {
        route: { contains: '/admin/vaults' },
        target: { contains: 'vault-1' },
        actor: { contains: 'mat', mode: 'insensitive' },
        createdAt: {
          gte: new Date('2026-12-01T00:00:00Z'),
          lte: new Date('2026-12-09T23:59:59Z'),
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
  });
});

describe('toJsonBody', () => {
  it('omite segredos em qualquer nível', () => {
    expect(
      toJsonBody({
        title: 'Aviso',
        apiKey: 'x',
        nested: { privateKey: 'y', ok: 1, list: [{ token: 'z' }] },
      }),
    ).toEqual({
      title: 'Aviso',
      apiKey: '[omitido]',
      nested: {
        privateKey: '[omitido]',
        ok: 1,
        list: [{ token: '[omitido]' }],
      },
    });
  });

  it('corpo grande fica só com o tamanho', () => {
    const body = { text: 'a'.repeat(MAX_BODY_CHARS + 1) };
    expect(toJsonBody(body)).toEqual({
      truncated: true,
      chars: JSON.stringify(body).length,
    });
  });
});
