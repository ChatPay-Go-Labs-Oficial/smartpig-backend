import { NotFoundException } from '@nestjs/common';
import { BlindPayKycStatus } from '@prisma/client';
import type { PrismaService } from '../infra/prisma/prisma.service';
import { KycSituationService } from './kyc-situation.service';
import type { EtherfuseKycService } from './etherfuse-kyc.service';
import {
  BlindPayKycProvider,
  blindPayKycState,
} from './providers/blindpay-kyc.provider';

function receiver(extra: Record<string, unknown> = {}) {
  return {
    id: 'loc_br',
    userId: 'u1',
    blindpayReceiverId: 're_br',
    country: 'BR',
    kycStatus: BlindPayKycStatus.APPROVED,
    kycWarnings: null,
    rfiExpiresAt: null,
    rfiAnsweredAt: null,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    bankAccounts: [{ id: 'ba_1' }],
    blockchainWallets: [{ id: 'bw_1' }],
    kycAttempts: [],
    ...extra,
  };
}

describe('KycSituationService (cadastro em formato neutro)', () => {
  const prisma = {
    blindPayReceiver: { findUnique: jest.fn(), findMany: jest.fn() },
  };
  const blindpay = {
    id: 'blindpay' as const,
    getState: jest.fn(),
    storedState: jest.fn((r: { kycStatus: BlindPayKycStatus }) =>
      blindPayKycState({
        kycStatus: r.kycStatus,
        warnings: null,
        rfi: null,
        country: 'BR',
      }),
    ),
    getInfoRequest: jest.fn(),
    fileLink: jest.fn(),
  };
  const etherfuse = { getSituation: jest.fn() };
  const service = new KycSituationService(
    prisma as unknown as PrismaService,
    blindpay as unknown as BlindPayKycProvider,
    etherfuse as unknown as EtherfuseKycService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.blindPayReceiver.findMany.mockResolvedValue([]);
  });

  describe('getSituation', () => {
    it('sem cadastro no país: not_started, sem consultar o provedor', async () => {
      prisma.blindPayReceiver.findUnique.mockResolvedValue(null);

      await expect(service.getSituation('u1', 'ar')).resolves.toMatchObject({
        country: 'AR',
        status: 'not_started',
        provider: null,
      });
      expect(prisma.blindPayReceiver.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId_country: { userId: 'u1', country: 'AR' } },
        }),
      );
      expect(blindpay.getState).not.toHaveBeenCalled();
    });

    it('consulta o provedor e junta o que o banco sabe', async () => {
      const resubmitted = new Date('2026-12-05T10:00:00Z');
      prisma.blindPayReceiver.findUnique.mockResolvedValue(
        receiver({
          country: 'MX',
          blockchainWallets: [],
          kycAttempts: [{ createdAt: resubmitted }],
        }),
      );
      blindpay.getState.mockResolvedValue({
        status: 'in_review',
        rejection: null,
        infoRequest: null,
      });

      const situation = await service.getSituation('u1', 'MX');

      expect(situation).toMatchObject({
        country: 'MX',
        status: 'incomplete',
        provider: 'blindpay',
        missing: ['wallet'],
        submittedAt: resubmitted.toISOString(),
      });
    });

    it('país fora dos atendidos: 400', async () => {
      await expect(service.getSituation('u1', 'US')).rejects.toMatchObject({
        response: { code: 'RAMP_COUNTRY_UNSUPPORTED' },
      });
    });

    it('com provider=etherfuse no México, o cadastro da Etherfuse', async () => {
      const situation = { status: 'in_review', provider: 'etherfuse' };
      etherfuse.getSituation.mockResolvedValue(situation);

      await expect(service.getSituation('u1', 'MX', 'etherfuse')).resolves.toBe(
        situation,
      );
      expect(etherfuse.getSituation).toHaveBeenCalledWith('u1');
      expect(prisma.blindPayReceiver.findUnique).not.toHaveBeenCalled();
    });

    it('Etherfuse fora do México ou provedor desconhecido: 400', async () => {
      for (const [country, provider] of [
        ['BR', 'etherfuse'],
        ['MX', 'outro'],
      ]) {
        await expect(
          service.getSituation('u1', country, provider),
        ).rejects.toMatchObject({
          response: { code: 'RAMP_ROUTE_UNAVAILABLE' },
        });
      }
      expect(etherfuse.getSituation).not.toHaveBeenCalled();
    });

    it('provider=blindpay é o cadastro do país, como sem provedor', async () => {
      prisma.blindPayReceiver.findUnique.mockResolvedValue(null);

      await expect(
        service.getSituation('u1', 'MX', 'blindpay'),
      ).resolves.toMatchObject({ country: 'MX', status: 'not_started' });
      expect(etherfuse.getSituation).not.toHaveBeenCalled();
    });
  });

  it('lista os cadastros de todos os países, sem consultar o provedor', async () => {
    prisma.blindPayReceiver.findMany.mockResolvedValue([
      receiver(),
      receiver({
        id: 'loc_mx',
        country: 'MX',
        kycStatus: BlindPayKycStatus.VERIFYING,
      }),
    ]);

    const list = await service.listSituations('u1');

    expect(list.map((s) => [s.country, s.status])).toEqual([
      ['BR', 'approved'],
      ['MX', 'in_review'],
    ]);
    expect(blindpay.getState).not.toHaveBeenCalled();
  });

  it('pedido de informação e link da foto pelo provedor do cadastro', async () => {
    const mx = receiver({ id: 'loc_mx', country: 'MX' });
    prisma.blindPayReceiver.findUnique.mockResolvedValue(mx);
    blindpay.getInfoRequest.mockResolvedValue(null);
    blindpay.fileLink.mockResolvedValue({ url: 'u', expiresAt: 'e' });

    await expect(service.getInfoRequest('u1', 'MX')).resolves.toBeNull();
    await expect(service.fileLink('u1', 'selfie', 'MX')).resolves.toEqual({
      url: 'u',
      expiresAt: 'e',
    });
    expect(blindpay.fileLink).toHaveBeenCalledWith(mx, 'selfie');
    expect(prisma.blindPayReceiver.findUnique).toHaveBeenLastCalledWith({
      where: { userId_country: { userId: 'u1', country: 'MX' } },
    });
  });

  it('sem cadastro: 404, como hoje', async () => {
    prisma.blindPayReceiver.findUnique.mockResolvedValue(null);

    await expect(service.fileLink('u1', 'selfie')).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.getInfoRequest('u1')).rejects.toThrow(
      NotFoundException,
    );
  });
});
