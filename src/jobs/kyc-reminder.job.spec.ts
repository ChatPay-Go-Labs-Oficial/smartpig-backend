import { Logger } from '@nestjs/common';
import { KycReminderJob } from './kyc-reminder.job';

describe('KycReminderJob', () => {
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  it('pede os lembretes ao serviço do cadastro', async () => {
    const kyc = {
      fillMissingRfiDeadlines: jest.fn().mockResolvedValue(1),
      sendRfiReminders: jest.fn().mockResolvedValue(2),
    };
    const job = new KycReminderJob(kyc as never);

    await job.remind();

    expect(kyc.fillMissingRfiDeadlines).toHaveBeenCalledTimes(1);
    expect(kyc.sendRfiReminders).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'Prazos do pedido de informação recuperados: 1',
    );
    expect(log).toHaveBeenCalledWith('Lembretes do pedido de informação: 2');
  });

  it('falha vira log, e a próxima rodada roda normalmente', async () => {
    const kyc = {
      fillMissingRfiDeadlines: jest.fn().mockResolvedValue(0),
      sendRfiReminders: jest
        .fn()
        .mockRejectedValueOnce(new Error('banco fora'))
        .mockResolvedValueOnce(0),
    };
    const job = new KycReminderJob(kyc as never);

    await expect(job.remind()).resolves.toBeUndefined();
    await job.remind();

    expect(error).toHaveBeenCalledWith(
      'Lembretes do pedido de informação falharam: banco fora',
    );
    expect(kyc.sendRfiReminders).toHaveBeenCalledTimes(2);
  });

  it('não sobrepõe rodadas', async () => {
    let finish: (n: number) => void = () => undefined;
    const kyc = {
      fillMissingRfiDeadlines: jest.fn().mockResolvedValue(0),
      sendRfiReminders: jest.fn(
        () => new Promise<number>((resolve) => (finish = resolve)),
      ),
    };
    const job = new KycReminderJob(kyc as never);

    const first = job.remind();
    await job.remind();
    finish(0);
    await first;

    expect(kyc.sendRfiReminders).toHaveBeenCalledTimes(1);
  });
});
