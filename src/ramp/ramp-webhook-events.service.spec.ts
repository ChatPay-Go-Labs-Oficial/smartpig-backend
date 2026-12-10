import { Prisma } from '@prisma/client';
import { RampWebhookEventsService } from './ramp-webhook-events.service';

const duplicate = () =>
  new Prisma.PrismaClientKnownRequestError('unique', {
    code: 'P2002',
    clientVersion: 'test',
  });

function harness() {
  const prisma = {
    rampWebhookEvent: {
      create: jest.fn().mockResolvedValue({ id: 'wh_1' }),
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  return {
    prisma,
    service: new RampWebhookEventsService(prisma as any),
  };
}

describe('RampWebhookEventsService', () => {
  it('aviso novo é registrado e segue para processar', async () => {
    const { service, prisma } = harness();

    const claim = await service.claim(
      'blindpay',
      'msg_1',
      'payin.update',
      'pi_1',
    );

    expect(claim).toEqual({ id: 'wh_1' });
    expect(prisma.rampWebhookEvent.create).toHaveBeenCalledWith({
      data: {
        provider: 'blindpay',
        eventId: 'msg_1',
        eventType: 'payin.update',
        resourceId: 'pi_1',
      },
    });
  });

  it('aviso repetido já processado não segue', async () => {
    const { service, prisma } = harness();
    prisma.rampWebhookEvent.create.mockRejectedValue(duplicate());
    prisma.rampWebhookEvent.findUnique.mockResolvedValue({
      id: 'wh_1',
      processedAt: new Date(),
    });

    await expect(service.claim('blindpay', 'msg_1')).resolves.toBeNull();
    expect(prisma.rampWebhookEvent.findUnique).toHaveBeenCalledWith({
      where: { provider_eventId: { provider: 'blindpay', eventId: 'msg_1' } },
    });
  });

  it('aviso repetido que caiu no meio da primeira vez é processado de novo', async () => {
    const { service, prisma } = harness();
    prisma.rampWebhookEvent.create.mockRejectedValue(duplicate());
    prisma.rampWebhookEvent.findUnique.mockResolvedValue({
      id: 'wh_1',
      processedAt: null,
    });

    await expect(service.claim('blindpay', 'msg_1')).resolves.toEqual({
      id: 'wh_1',
    });
  });

  it('aviso sem id é processado sem registro', async () => {
    const { service, prisma } = harness();

    await expect(service.claim('blindpay', undefined)).resolves.toEqual({
      id: null,
    });
    await service.markProcessed({ id: null });

    expect(prisma.rampWebhookEvent.create).not.toHaveBeenCalled();
    expect(prisma.rampWebhookEvent.update).not.toHaveBeenCalled();
  });

  it('outro erro do banco não é engolido', async () => {
    const { service, prisma } = harness();
    prisma.rampWebhookEvent.create.mockRejectedValue(new Error('banco fora'));

    await expect(service.claim('blindpay', 'msg_1')).rejects.toThrow(
      'banco fora',
    );
  });

  it('marca como processado', async () => {
    const { service, prisma } = harness();

    await service.markProcessed({ id: 'wh_1' });

    expect(prisma.rampWebhookEvent.update).toHaveBeenCalledWith({
      where: { id: 'wh_1' },
      data: { processedAt: expect.any(Date) },
    });
  });
});
