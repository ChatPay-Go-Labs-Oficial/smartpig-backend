import { Logger } from '@nestjs/common';
import { RampStatus } from '@prisma/client';
import { RampReconciliationJob } from './ramp-reconciliation.job';

const NOW = new Date('2026-12-08T12:00:00Z');
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

function harness() {
  const prisma = {
    onrampTransaction: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    offrampTransaction: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  const orders = {
    reconcileDeposit: jest.fn((txn) => Promise.resolve(txn)),
    reconcileWithdrawal: jest.fn((txn) => Promise.resolve(txn)),
    expireWithdrawal: jest.fn((txn) =>
      Promise.resolve({ ...txn, status: RampStatus.EXPIRED }),
    ),
    settleWithdrawalSend: jest.fn((txn) => Promise.resolve(txn)),
  };
  const job = new RampReconciliationJob(prisma as any, orders as any);
  return { job, prisma, orders };
}

/** A consulta de saques da rodada: a 1ª é a dos sem assinatura. */
const unsignedQuery = (prisma: ReturnType<typeof harness>['prisma']) =>
  prisma.offrampTransaction.findMany.mock.calls[0][0];
const dueQuery = (mock: jest.Mock, call = 0) => mock.mock.calls[call][0];

describe('RampReconciliationJob', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('expira o saque sem assinatura há 24 horas, sem nada no provedor', async () => {
    const { job, prisma, orders } = harness();
    const unsigned = { id: 'saq_1', status: RampStatus.DELEGATION_NEEDED };
    prisma.offrampTransaction.findMany.mockResolvedValueOnce([unsigned]);

    await job.reconcile();

    expect(unsignedQuery(prisma).where).toEqual({
      status: { in: [RampStatus.PENDING, RampStatus.DELEGATION_NEEDED] },
      blindpayPayoutId: null,
      // Na Etherfuse, o pedido só é gravado depois do envio.
      etherfuseOrderId: null,
      // Envio marcado pode ter saído: quem decide é a conferência na rede.
      signedDelegationHash: null,
      updatedAt: { lt: ago(24 * HOUR) },
    });
    expect(orders.expireWithdrawal).toHaveBeenCalledWith(unsigned);
    // Expirar não é conferência: a hora da conferência não muda.
    expect(prisma.offrampTransaction.update).not.toHaveBeenCalled();
  });

  it('confere o que está na vez e grava a hora da conferência', async () => {
    const { job, prisma, orders } = harness();
    const dep = { id: 'dep_1', status: RampStatus.AWAITING_PAYMENT };
    const saq = { id: 'saq_2', status: RampStatus.PROCESSING };
    prisma.onrampTransaction.findMany.mockResolvedValueOnce([dep]);
    prisma.offrampTransaction.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([saq]);

    await job.reconcile();

    expect(orders.reconcileDeposit).toHaveBeenCalledWith(dep);
    expect(orders.reconcileWithdrawal).toHaveBeenCalledWith(saq);
    expect(prisma.onrampTransaction.update).toHaveBeenCalledWith({
      where: { id: 'dep_1' },
      data: { reconciledAt: NOW },
    });
    expect(prisma.offrampTransaction.update).toHaveBeenCalledWith({
      where: { id: 'saq_2' },
      data: { reconciledAt: NOW },
    });
  });

  it('na vez: com id no provedor, quieto há 10 minutos, recente, antigo devagar e falha do último dia', async () => {
    const { job, prisma } = harness();

    await job.reconcile();

    const deposits = dueQuery(prisma.onrampTransaction.findMany);
    const [due, withProviderId] = deposits.where.AND;
    expect(withProviderId).toEqual({
      OR: [
        { blindpayPayinId: { not: null } },
        { etherfuseOrderId: { not: null } },
      ],
    });
    expect(due).toMatchObject({ updatedAt: { lt: ago(10 * 60_000) } });
    expect(deposits.orderBy).toEqual({
      reconciledAt: { sort: 'asc', nulls: 'first' },
    });
    expect(deposits.take).toBe(50);
    const [recent, old, failed] = due.OR;
    expect(recent).toEqual({
      status: { in: expect.arrayContaining([RampStatus.ON_HOLD]) },
      createdAt: { gte: ago(24 * HOUR) },
    });
    expect(old).toMatchObject({
      createdAt: { lt: ago(24 * HOUR) },
      OR: [{ reconciledAt: null }, { reconciledAt: { lt: ago(6 * HOUR) } }],
    });
    expect(failed).toEqual({
      status: RampStatus.FAILED,
      completedAt: { gte: ago(24 * HOUR) },
      OR: [{ reconciledAt: null }, { reconciledAt: { lt: ago(HOUR) } }],
    });
    expect(recent.status.in).not.toContain(RampStatus.COMPLETED);
    expect(recent.status.in).not.toContain(RampStatus.EXPIRED);

    const withdrawals = dueQuery(prisma.offrampTransaction.findMany, 1);
    expect(withdrawals.where.AND[1]).toEqual({
      OR: [
        { blindpayPayoutId: { not: null } },
        { etherfuseOrderId: { not: null } },
        // Saiu da carteira sem o id da BlindPay: achado pela cotação.
        {
          provider: 'blindpay',
          blindpayQuoteId: { not: null },
          signedDelegationHash: { not: null },
          status: { in: [RampStatus.PROCESSING, RampStatus.ON_HOLD] },
        },
      ],
    });
  });

  it('confere na rede o envio marcado e sem resultado, quieto há 10 minutos', async () => {
    const { job, prisma, orders } = harness();
    const sending = { id: 'saq_3', status: RampStatus.DELEGATION_NEEDED };
    prisma.offrampTransaction.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sending, { id: 'saq_4' }]);
    orders.settleWithdrawalSend.mockRejectedValueOnce(new Error('fora do ar'));

    await job.reconcile();

    expect(dueQuery(prisma.offrampTransaction.findMany, 2).where).toEqual({
      status: RampStatus.DELEGATION_NEEDED,
      signedDelegationHash: { not: null },
      updatedAt: { lt: ago(10 * 60_000) },
    });
    expect(orders.settleWithdrawalSend).toHaveBeenCalledWith(sending);
    // Uma falha não para as outras.
    expect(orders.settleWithdrawalSend).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('saq_3: falha ao conferir o envio: fora do ar'),
    );
  });

  it('erro do provedor numa conferência não para as outras', async () => {
    const { job, prisma, orders } = harness();
    prisma.onrampTransaction.findMany.mockResolvedValueOnce([
      { id: 'dep_1' },
      { id: 'dep_2' },
    ]);
    orders.reconcileDeposit.mockRejectedValueOnce(new Error('fora do ar'));

    await job.reconcile();

    expect(orders.reconcileDeposit).toHaveBeenCalledTimes(2);
    // A que falhou também recebe a hora, para não tomar a vez das outras.
    expect(prisma.onrampTransaction.update).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('dep_1: conciliação falhou: fora do ar'),
    );
  });

  it('não roda duas vezes ao mesmo tempo', async () => {
    const { job, prisma } = harness();
    let release!: (rows: unknown[]) => void;
    prisma.offrampTransaction.findMany.mockReturnValueOnce(
      new Promise((resolve) => (release = resolve)),
    );

    const first = job.reconcile();
    await job.reconcile();
    release([]);
    await first;

    // Só a rodada que começou consultou: sem assinatura, na vez e envio
    // marcado.
    expect(prisma.offrampTransaction.findMany).toHaveBeenCalledTimes(3);
    expect(prisma.onrampTransaction.findMany).toHaveBeenCalledTimes(1);
  });

  it('resumo de hora em hora do que está em andamento há mais de um dia', async () => {
    const { job, prisma } = harness();
    prisma.offrampTransaction.findMany.mockResolvedValueOnce([
      { id: 'saq_9', status: RampStatus.ON_HOLD },
    ]);

    await job.reportStuck();

    expect(prisma.onrampTransaction.findMany.mock.calls[0][0].where).toEqual({
      status: { in: [RampStatus.PROCESSING, RampStatus.ON_HOLD] },
      createdAt: { lt: ago(24 * HOUR) },
    });
    expect(warn).toHaveBeenCalledWith(
      'Em andamento há mais de 24 horas: 0 depósito(s), 1 saque(s) [saq_9 (ON_HOLD)]',
    );
  });

  it('nada parado: sem resumo', async () => {
    const { job } = harness();

    await job.reportStuck();

    expect(warn).not.toHaveBeenCalled();
  });
});
