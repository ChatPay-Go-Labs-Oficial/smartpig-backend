import { BadRequestException } from '@nestjs/common';
import { RampDirection, RampStatus } from '@prisma/client';
import { RampTransactionsAdminController } from './ramp-transactions.admin.controller';

function harness() {
  const result = {
    direction: RampDirection.DEPOSIT,
    id: 'dep_1',
    provider: 'blindpay',
    before: RampStatus.AWAITING_PAYMENT,
    atProvider: RampStatus.COMPLETED,
    after: RampStatus.COMPLETED,
    changed: true,
  };
  const orders = { reconcileManually: jest.fn().mockResolvedValue(result) };
  const audit = {
    currentActionId: jest.fn().mockReturnValue('act_1'),
    recordChange: jest.fn(),
  };
  const controller = new RampTransactionsAdminController(
    orders as any,
    audit as any,
  );
  return { controller, orders, audit, result };
}

describe('RampTransactionsAdminController', () => {
  it('confere a operação ligada à ação e registra o antes e o depois', async () => {
    const { controller, orders, audit, result } = harness();

    const response = await controller.reconcile('Deposit', 'dep_1');

    expect(response).toBe(result);
    expect(orders.reconcileManually).toHaveBeenCalledWith(
      RampDirection.DEPOSIT,
      'dep_1',
      'act_1',
    );
    expect(audit.recordChange).toHaveBeenCalledWith(
      { status: RampStatus.AWAITING_PAYMENT },
      { status: RampStatus.COMPLETED, atProvider: RampStatus.COMPLETED },
    );
  });

  it('aceita saque e recusa outro sentido', async () => {
    const { controller, orders } = harness();

    await controller.reconcile('withdraw', 'saq_1');
    expect(orders.reconcileManually).toHaveBeenCalledWith(
      RampDirection.WITHDRAW,
      'saq_1',
      'act_1',
    );

    await expect(controller.reconcile('sideways', 'x')).rejects.toThrow(
      BadRequestException,
    );
  });
});
