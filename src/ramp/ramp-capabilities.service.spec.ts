import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RampAvailability, RampDirection } from '@prisma/client';
import {
  RampCapabilitiesService,
  isRouteAvailable,
} from './ramp-capabilities.service';

function row(
  country: string,
  direction: RampDirection,
  availability: RampAvailability,
  allowedUserIds: string[] = [],
) {
  return {
    id: `ramp_${country}_${direction}`,
    country,
    direction,
    provider: 'blindpay',
    availability,
    allowedUserIds,
    minUsd: new Prisma.Decimal(10),
    maxUsd: new Prisma.Decimal(10000),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('RampCapabilitiesService', () => {
  function createHarness() {
    const prisma = {
      rampRouteConfig: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      user: { findMany: jest.fn() },
    };
    const audit = { recordChange: jest.fn() };
    return {
      service: new RampCapabilitiesService(prisma as any, audit as any),
      prisma,
      audit,
    };
  }

  describe('isRouteAvailable', () => {
    it('ligada vale para todos; desligada, para ninguém', () => {
      expect(
        isRouteAvailable(row('BR', RampDirection.DEPOSIT, 'ENABLED'), 'u1'),
      ).toBe(true);
      expect(
        isRouteAvailable(row('BR', RampDirection.DEPOSIT, 'DISABLED'), 'u1'),
      ).toBe(false);
    });

    it('restrita vale só para quem está na lista', () => {
      const config = row('MX', RampDirection.DEPOSIT, 'RESTRICTED', ['u1']);
      expect(isRouteAvailable(config, 'u1')).toBe(true);
      expect(isRouteAvailable(config, 'u2')).toBe(false);
    });

    it('sem configuração, a rota não existe', () => {
      expect(isRouteAvailable(null, 'u1')).toBe(false);
    });
  });

  describe('listForUser', () => {
    it('lista os 4 países com método, limites e cadastro, resolvido para a conta', async () => {
      const { service, prisma } = createHarness();
      prisma.rampRouteConfig.findMany.mockResolvedValue([
        row('BR', RampDirection.DEPOSIT, 'ENABLED'),
        row('BR', RampDirection.WITHDRAW, 'ENABLED'),
        row('CO', RampDirection.DEPOSIT, 'RESTRICTED', ['u1']),
        row('CO', RampDirection.WITHDRAW, 'RESTRICTED'),
      ]);

      const result = await service.listForUser('u1');

      expect(result.map((c) => c.country)).toEqual(['BR', 'MX', 'AR', 'CO']);
      const br = result[0];
      expect(br).toMatchObject({
        fiatCurrency: 'BRL',
        wholeUnitOnly: false,
        deposit: [
          {
            provider: 'blindpay',
            method: 'pix',
            available: true,
            minUsd: '10.00',
            maxUsd: '10000.00',
            kyc: { provider: 'blindpay', level: 'standard' },
          },
        ],
      });
      const mx = result[1];
      expect(mx.deposit).toEqual([]);
      expect(mx.withdraw).toEqual([]);
      const co = result[3];
      expect(co.fiatCurrency).toBe('COP');
      expect(co.wholeUnitOnly).toBe(true);
      expect(co.deposit[0]).toMatchObject({
        method: 'pse',
        available: true,
        kyc: { level: 'enhanced' },
      });
      expect(co.withdraw[0]).toMatchObject({
        method: 'ach_cop',
        available: false,
      });
    });

    it('não expõe a lista de contas', async () => {
      const { service, prisma } = createHarness();
      prisma.rampRouteConfig.findMany.mockResolvedValue([
        row('AR', RampDirection.DEPOSIT, 'RESTRICTED', ['u1', 'u2']),
      ]);

      const result = await service.listForUser('u1');

      expect(JSON.stringify(result)).not.toContain('u2');
    });

    it('ignora provedor fora da lista', async () => {
      const { service, prisma } = createHarness();
      prisma.rampRouteConfig.findMany.mockResolvedValue([
        { ...row('MX', RampDirection.DEPOSIT, 'ENABLED'), provider: 'outro' },
      ]);

      const result = await service.listForUser('u1');

      expect(result[1].deposit).toEqual([]);
    });
  });

  describe('assertAvailable', () => {
    it('passa quando a rota está liberada para a conta', async () => {
      const { service, prisma } = createHarness();
      prisma.rampRouteConfig.findUnique.mockResolvedValue(
        row('MX', RampDirection.WITHDRAW, 'RESTRICTED', ['u1']),
      );

      await expect(
        service.assertAvailable('u1', 'MX', RampDirection.WITHDRAW),
      ).resolves.toMatchObject({ country: 'MX', minUsd: expect.anything() });
      expect(prisma.rampRouteConfig.findUnique).toHaveBeenCalledWith({
        where: {
          country_direction_provider: {
            country: 'MX',
            direction: RampDirection.WITHDRAW,
            provider: 'blindpay',
          },
        },
      });
    });

    it('recusa com código quando a rota está desligada ou não existe', async () => {
      const { service, prisma } = createHarness();
      prisma.rampRouteConfig.findUnique.mockResolvedValueOnce(
        row('BR', RampDirection.DEPOSIT, 'DISABLED'),
      );
      prisma.rampRouteConfig.findUnique.mockResolvedValueOnce(null);

      for (let i = 0; i < 2; i++) {
        const error = await service
          .assertAvailable('u1', 'BR', RampDirection.DEPOSIT)
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ForbiddenException);
        expect((error as ForbiddenException).getResponse()).toMatchObject({
          code: 'RAMP_ROUTE_UNAVAILABLE',
        });
      }
    });
  });

  describe('updateConfig', () => {
    it('muda estado, lista e limites de uma rota existente', async () => {
      const { service, prisma, audit } = createHarness();
      prisma.rampRouteConfig.findUnique.mockResolvedValue(
        row('MX', RampDirection.DEPOSIT, 'RESTRICTED'),
      );
      prisma.user.findMany.mockResolvedValue([{ id: 'u1' }]);
      prisma.rampRouteConfig.update.mockResolvedValue({
        ...row('MX', RampDirection.DEPOSIT, 'RESTRICTED', ['u1']),
        minUsd: new Prisma.Decimal(5),
      });

      await service.updateConfig('mx', 'deposit', 'BlindPay', {
        availability: RampAvailability.RESTRICTED,
        allowedUserIds: ['u1', ' u1 '],
        minUsd: 5,
      });

      const call = prisma.rampRouteConfig.update.mock.calls[0][0];
      expect(call.where).toEqual({
        country_direction_provider: {
          country: 'MX',
          direction: RampDirection.DEPOSIT,
          provider: 'blindpay',
        },
      });
      expect(call.data.availability).toBe('RESTRICTED');
      expect(call.data.allowedUserIds).toEqual(['u1']);
      expect(call.data.minUsd.toFixed(2)).toBe('5.00');
      expect(call.data.maxUsd.toFixed(2)).toBe('10000.00');
      // O antes e o depois vão para o registro da ação de administração.
      expect(audit.recordChange).toHaveBeenCalledWith(
        expect.objectContaining({ allowedUserIds: [], minUsd: '10' }),
        expect.objectContaining({ allowedUserIds: ['u1'], minUsd: '5' }),
      );
    });

    it('recusa país, sentido e provedor desconhecidos', async () => {
      const { service } = createHarness();
      await expect(
        service.updateConfig('US', 'deposit', 'blindpay', {}),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.updateConfig('MX', 'sideways', 'blindpay', {}),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.updateConfig('MX', 'deposit', 'outro', {}),
      ).rejects.toThrow(BadRequestException);
    });

    it('recusa rota que não existe', async () => {
      const { service, prisma } = createHarness();
      prisma.rampRouteConfig.findUnique.mockResolvedValue(null);
      await expect(
        service.updateConfig('MX', 'deposit', 'blindpay', {}),
      ).rejects.toThrow(NotFoundException);
    });

    it('recusa mínimo acima do máximo', async () => {
      const { service, prisma } = createHarness();
      prisma.rampRouteConfig.findUnique.mockResolvedValue(
        row('MX', RampDirection.DEPOSIT, 'ENABLED'),
      );
      await expect(
        service.updateConfig('MX', 'deposit', 'blindpay', { minUsd: 20000 }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.rampRouteConfig.update).not.toHaveBeenCalled();
    });

    it('recusa conta que não existe e diz qual', async () => {
      const { service, prisma } = createHarness();
      prisma.rampRouteConfig.findUnique.mockResolvedValue(
        row('MX', RampDirection.DEPOSIT, 'RESTRICTED'),
      );
      prisma.user.findMany.mockResolvedValue([{ id: 'u1' }]);

      const error = await service
        .updateConfig('MX', 'deposit', 'blindpay', {
          allowedUserIds: ['u1', 'nao-existe'],
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getResponse()).toMatchObject({
        code: 'RAMP_ROUTE_UNKNOWN_USERS',
        details: { unknownUserIds: ['nao-existe'] },
      });
      expect(prisma.rampRouteConfig.update).not.toHaveBeenCalled();
    });
  });
});
