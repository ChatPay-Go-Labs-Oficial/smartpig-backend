import { Prisma, RampEventSource, RampStatus } from '@prisma/client';
import { RampTransitionsService } from './ramp-transitions.service';

function harness() {
  const prisma = {
    onrampTransaction: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
    },
    offrampTransaction: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
    },
    rampStatusEvent: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
    cb(prisma),
  );
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const service = new RampTransitionsService(
    prisma as any,
    notifications as any,
  );
  return { service, prisma, notifications };
}

const deposit = (status: RampStatus) =>
  ({
    id: 'dep_1',
    userId: 'u1',
    status,
    amountUsdc: new Prisma.Decimal(1050),
  }) as any;

describe('RampTransitionsService', () => {
  it('outro caminho mudou no meio: relê e decide de novo', async () => {
    const { service, prisma, notifications } = harness();
    // A sincronização leu "esperando pagamento", mas o aviso de conclusão
    // gravou antes dela.
    prisma.onrampTransaction.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.onrampTransaction.findUnique.mockResolvedValue(
      deposit(RampStatus.COMPLETED),
    );

    const result = await service.deposit(deposit(RampStatus.AWAITING_PAYMENT), {
      status: RampStatus.PROCESSING,
      source: RampEventSource.SYNC,
    });

    expect(result.status).toBe(RampStatus.COMPLETED);
    expect(prisma.onrampTransaction.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.rampStatusEvent.create).not.toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('outro caminho mudou para um estado que ainda permite a mudança', async () => {
    const { service, prisma, notifications } = harness();
    prisma.onrampTransaction.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.onrampTransaction.findUnique
      .mockResolvedValueOnce(deposit(RampStatus.PROCESSING))
      .mockResolvedValueOnce(deposit(RampStatus.COMPLETED));

    await service.deposit(deposit(RampStatus.AWAITING_PAYMENT), {
      status: RampStatus.COMPLETED,
      source: RampEventSource.WEBHOOK,
    });

    expect(prisma.onrampTransaction.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'dep_1', status: RampStatus.PROCESSING },
      data: expect.objectContaining({ status: RampStatus.COMPLETED }),
    });
    expect(prisma.rampStatusEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        fromStatus: RampStatus.PROCESSING,
        toStatus: RampStatus.COMPLETED,
      }),
    });
    expect(notifications.notify).toHaveBeenCalledTimes(1);
  });

  it('falha sem motivo conhecido grava o motivo genérico', async () => {
    const { service, prisma } = harness();

    await service.deposit(deposit(RampStatus.PROCESSING), {
      status: RampStatus.FAILED,
      source: RampEventSource.SYNC,
    });

    expect(prisma.onrampTransaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ failureCode: 'PROVIDER_FAILED' }),
      }),
    );
  });

  it('estorno sem detalhe mantém o motivo da falha anterior', async () => {
    const { service, prisma } = harness();
    const failed = {
      ...deposit(RampStatus.FAILED),
      failureCode: 'BANK_TRANSFER_FAILED',
    };

    await service.withdrawal(failed, {
      status: RampStatus.REFUNDED,
      source: RampEventSource.WEBHOOK,
      failureCode: 'PROVIDER_FAILED',
    });

    expect(prisma.offrampTransaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: RampStatus.REFUNDED,
          failureCode: 'BANK_TRANSFER_FAILED',
        }),
      }),
    );
  });

  it('motivo específico novo substitui o genérico', async () => {
    const { service, prisma } = harness();
    const failed = {
      ...deposit(RampStatus.FAILED),
      failureCode: 'PROVIDER_FAILED',
    };

    await service.withdrawal(failed, {
      status: RampStatus.REFUNDED,
      source: RampEventSource.SYNC,
      failureCode: 'BANK_TRANSFER_FAILED',
    });

    expect(prisma.offrampTransaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ failureCode: 'BANK_TRANSFER_FAILED' }),
      }),
    );
  });

  it('estado em andamento não grava data de conclusão nem motivo', async () => {
    const { service, prisma } = harness();

    await service.deposit(deposit(RampStatus.AWAITING_PAYMENT), {
      status: RampStatus.PROCESSING,
      source: RampEventSource.WEBHOOK,
      failureCode: 'PAYMENT_NOT_RECEIVED',
    });

    const data = prisma.onrampTransaction.updateMany.mock.calls[0][0].data;
    expect(data).toEqual({ status: RampStatus.PROCESSING });
  });

  it('saque expirado: encerra sem motivo e sem aviso no celular', async () => {
    const { service, prisma, notifications } = harness();
    prisma.offrampTransaction.findUnique.mockResolvedValue(
      deposit(RampStatus.EXPIRED),
    );

    await service.withdrawal(deposit(RampStatus.DELEGATION_NEEDED), {
      status: RampStatus.EXPIRED,
      source: RampEventSource.RECONCILIATION,
    });

    const data = prisma.offrampTransaction.updateMany.mock.calls[0][0].data;
    expect(data).toEqual({
      status: RampStatus.EXPIRED,
      completedAt: expect.any(Date),
    });
    expect(prisma.rampStatusEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        fromStatus: RampStatus.DELEGATION_NEEDED,
        toStatus: RampStatus.EXPIRED,
        source: RampEventSource.RECONCILIATION,
      }),
    });
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('concluído depois da falha apaga o motivo e avisa a conclusão', async () => {
    const { service, prisma, notifications } = harness();
    const failed = {
      ...deposit(RampStatus.FAILED),
      failureCode: 'PAYMENT_NOT_RECEIVED',
    };

    await service.deposit(failed, {
      status: RampStatus.COMPLETED,
      source: RampEventSource.RECONCILIATION,
    });

    expect(prisma.onrampTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'dep_1', status: RampStatus.FAILED },
      data: expect.objectContaining({
        status: RampStatus.COMPLETED,
        failureCode: null,
      }),
    });
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'ONRAMP_COMPLETED',
        dedupeKey: 'onramp:dep_1:COMPLETED',
      }),
    );
  });

  it('conferência manual: a linha da trilha leva o registro da ação', async () => {
    const { service, prisma } = harness();

    await service.deposit(deposit(RampStatus.AWAITING_PAYMENT), {
      status: RampStatus.COMPLETED,
      source: RampEventSource.MANUAL,
      adminActionId: 'act_1',
    });

    expect(prisma.rampStatusEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        toStatus: RampStatus.COMPLETED,
        source: RampEventSource.MANUAL,
        adminActionId: 'act_1',
      }),
    });
  });

  it('a criação é a primeira linha da trilha, sem estado de antes', async () => {
    const { service, prisma } = harness();

    await service.recordCreated(prisma as any, 'offramp', {
      id: 'saq_1',
      status: RampStatus.DELEGATION_NEEDED,
    });

    expect(prisma.rampStatusEvent.create).toHaveBeenCalledWith({
      data: {
        direction: 'WITHDRAW',
        transactionId: 'saq_1',
        fromStatus: null,
        toStatus: RampStatus.DELEGATION_NEEDED,
        source: 'APP',
      },
    });
  });
});
