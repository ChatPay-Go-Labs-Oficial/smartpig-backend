import { BadRequestException } from '@nestjs/common';
import { receiverWhere } from './kyc-receiver';

function prismaWith(countries: string[]) {
  const findMany = jest
    .fn()
    .mockResolvedValue(countries.map((country) => ({ country })));
  return { prisma: { blindPayReceiver: { findMany } } as never, findMany };
}

describe('receiverWhere (um cadastro por país)', () => {
  it('com país, o daquele país, sem olhar os outros', async () => {
    const { prisma, findMany } = prismaWith(['BR', 'MX']);

    await expect(receiverWhere(prisma, 'u1', ' mx ')).resolves.toEqual({
      userId_country: { userId: 'u1', country: 'MX' },
    });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('país fora dos atendidos: 400 RAMP_COUNTRY_UNSUPPORTED', async () => {
    const { prisma } = prismaWith([]);

    await expect(receiverWhere(prisma, 'u1', 'US')).rejects.toMatchObject({
      response: { code: 'RAMP_COUNTRY_UNSUPPORTED' },
    });
  });

  it('sem país, o do Brasil quando há mais de um', async () => {
    const { prisma } = prismaWith(['MX', 'BR']);

    await expect(receiverWhere(prisma, 'u1')).resolves.toEqual({
      userId_country: { userId: 'u1', country: 'BR' },
    });
  });

  it('sem país, o único', async () => {
    const { prisma } = prismaWith(['CO']);

    await expect(receiverWhere(prisma, 'u1')).resolves.toEqual({
      userId_country: { userId: 'u1', country: 'CO' },
    });
  });

  it('sem país e sem cadastro: uma chave que não acha nada', async () => {
    const { prisma } = prismaWith([]);

    await expect(receiverWhere(prisma, 'u1')).resolves.toEqual({
      userId_country: { userId: 'u1', country: 'BR' },
    });
  });

  it('sem país, com dois e nenhum do Brasil: 400 KYC_COUNTRY_REQUIRED', async () => {
    const { prisma } = prismaWith(['MX', 'AR']);

    const err = await receiverWhere(prisma, 'u1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err).toMatchObject({ response: { code: 'KYC_COUNTRY_REQUIRED' } });
  });
});
