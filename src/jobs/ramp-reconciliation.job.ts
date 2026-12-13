import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  type OfframpTransaction,
  type OnrampTransaction,
  RampStatus,
} from '@prisma/client';
import { PrismaService } from '../infra/prisma/prisma.service';
import { RampOrdersService } from '../ramp/ramp-orders.service';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Sem mudança há este tempo: aviso e sincronização tiveram a vez. */
const QUIET_MS = 10 * MINUTE;
/** Até um dia depois da criação, confere a cada rodada; depois, mais devagar. */
const RECENT_MS = 24 * HOUR;
const SLOW_RECHECK_MS = 6 * HOUR;
/** A falha do último dia ainda pode virar estorno ou, na Argentina, concluída. */
const FAILED_RECHECK_MS = HOUR;
/** Saque que ninguém assinou neste tempo, sem nenhuma ação, expira. */
const UNSIGNED_TTL_MS = 24 * HOUR;
/** Em andamento há mais que isto: aviso no log para o time (procedimento). */
const STUCK_MS = 24 * HOUR;
const BATCH = 50;

const OPEN: RampStatus[] = [
  RampStatus.PENDING,
  RampStatus.AWAITING_PAYMENT,
  RampStatus.DELEGATION_NEEDED,
  RampStatus.PROCESSING,
  RampStatus.ON_HOLD,
];
const UNSIGNED: RampStatus[] = [
  RampStatus.PENDING,
  RampStatus.DELEGATION_NEEDED,
];
const MOVING: RampStatus[] = [RampStatus.PROCESSING, RampStatus.ON_HOLD];

type Kind = 'onramp' | 'offramp';

/**
 * Conciliação de depósito e saque. Confere com o provedor o que não terminou
 * e o que falhou há pouco, caso um aviso tenha se perdido, e expira o saque
 * que ninguém assinou. Toda mudança passa pela mesma regra dos avisos e fica
 * na trilha com a origem RECONCILIATION.
 */
@Injectable()
export class RampReconciliationJob {
  private readonly logger = new Logger(RampReconciliationJob.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: RampOrdersService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async reconcile(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.expireUnsignedWithdrawals();
      await this.reconcileDeposits();
      await this.reconcileWithdrawals();
      await this.settleUnconfirmedSends();
    } finally {
      this.running = false;
    }
  }

  /** Resumo do que está parado demais, uma vez por hora. */
  @Cron(CronExpression.EVERY_HOUR)
  async reportStuck(): Promise<void> {
    const where = {
      status: { in: MOVING },
      createdAt: { lt: new Date(Date.now() - STUCK_MS) },
    };
    const select = { id: true, status: true } as const;
    const [deposits, withdrawals] = await Promise.all([
      this.prisma.onrampTransaction.findMany({ where, select, take: BATCH }),
      this.prisma.offrampTransaction.findMany({ where, select, take: BATCH }),
    ]);
    if (deposits.length + withdrawals.length === 0) return;
    const list = (rows: { id: string; status: RampStatus }[]) =>
      rows.map((r) => `${r.id} (${r.status})`).join(', ');
    this.logger.warn(
      `Em andamento há mais de 24 horas: ${deposits.length} depósito(s)` +
        `${deposits.length ? ` [${list(deposits)}]` : ''}, ` +
        `${withdrawals.length} saque(s)` +
        `${withdrawals.length ? ` [${list(withdrawals)}]` : ''}`,
    );
  }

  /**
   * Saque com o envio marcado e sem resultado (a rede ou a BlindPay não
   * respondeu, ou o processo caiu): confere a transação na rede.
   */
  private async settleUnconfirmedSends(): Promise<void> {
    const sending = await this.prisma.offrampTransaction.findMany({
      where: {
        status: RampStatus.DELEGATION_NEEDED,
        signedDelegationHash: { not: null },
        updatedAt: { lt: new Date(Date.now() - QUIET_MS) },
      },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
    });
    for (const txn of sending) {
      try {
        await this.orders.settleWithdrawalSend(txn);
      } catch (err) {
        this.logger.warn(
          `Saque ${txn.id}: falha ao conferir o envio: ${message(err)}`,
        );
      }
    }
  }

  private async expireUnsignedWithdrawals(): Promise<void> {
    const stale = await this.prisma.offrampTransaction.findMany({
      where: {
        status: { in: UNSIGNED },
        blindpayPayoutId: null,
        etherfuseOrderId: null,
        // Envio marcado: pode ter saído; quem decide é a conferência.
        signedDelegationHash: null,
        updatedAt: { lt: new Date(Date.now() - UNSIGNED_TTL_MS) },
      },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
    });
    let expired = 0;
    for (const txn of stale) {
      try {
        const after = await this.orders.expireWithdrawal(txn);
        if (after.status === RampStatus.EXPIRED) expired++;
      } catch (err) {
        this.logger.warn(`Saque ${txn.id}: falha ao expirar: ${message(err)}`);
      }
    }
    if (expired > 0) {
      this.logger.log(`${expired} saque(s) sem assinatura expirado(s)`);
    }
  }

  private async reconcileDeposits(): Promise<void> {
    const due = await this.prisma.onrampTransaction.findMany({
      where: {
        AND: [
          dueWhere(),
          {
            OR: [
              { blindpayPayinId: { not: null } },
              { etherfuseOrderId: { not: null } },
            ],
          },
        ],
      },
      orderBy: { reconciledAt: { sort: 'asc', nulls: 'first' } },
      take: BATCH,
    });
    for (const txn of due) {
      await this.check('onramp', txn, () => this.orders.reconcileDeposit(txn));
    }
  }

  private async reconcileWithdrawals(): Promise<void> {
    const due = await this.prisma.offrampTransaction.findMany({
      where: {
        AND: [
          dueWhere(),
          {
            OR: [
              { blindpayPayoutId: { not: null } },
              { etherfuseOrderId: { not: null } },
              // Saiu da carteira sem o id da BlindPay: a conferência o acha
              // pela cotação.
              {
                provider: 'blindpay',
                blindpayQuoteId: { not: null },
                signedDelegationHash: { not: null },
                status: { in: MOVING },
              },
            ],
          },
        ],
      },
      orderBy: { reconciledAt: { sort: 'asc', nulls: 'first' } },
      take: BATCH,
    });
    for (const txn of due) {
      await this.check('offramp', txn, () =>
        this.orders.reconcileWithdrawal(txn),
      );
    }
  }

  /**
   * Uma conferência. Com erro do provedor, passa à próxima; a hora da
   * conferência é gravada mesmo assim, para uma transação com problema não
   * tomar a vez das outras.
   */
  private async check(
    kind: Kind,
    txn: OnrampTransaction | OfframpTransaction,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await run();
    } catch (err) {
      this.logger.warn(
        `${kind === 'onramp' ? 'Depósito' : 'Saque'} ${txn.id}: ` +
          `conciliação falhou: ${message(err)}`,
      );
    }
    const data = { reconciledAt: new Date() };
    await (kind === 'onramp'
      ? this.prisma.onrampTransaction.update({ where: { id: txn.id }, data })
      : this.prisma.offrampTransaction.update({ where: { id: txn.id }, data }));
  }
}

/**
 * O que está na vez: com id no provedor, sem mudança recente e
 * - em andamento há menos de um dia; ou
 * - em andamento há mais, sem conferência nas últimas 6 horas; ou
 * - falhou no último dia, sem conferência na última hora.
 */
function dueWhere() {
  const now = Date.now();
  const dayAgo = new Date(now - RECENT_MS);
  const notCheckedSince = (ms: number) => [
    { reconciledAt: null },
    { reconciledAt: { lt: new Date(now - ms) } },
  ];
  return {
    updatedAt: { lt: new Date(now - QUIET_MS) },
    OR: [
      { status: { in: OPEN }, createdAt: { gte: dayAgo } },
      {
        status: { in: OPEN },
        createdAt: { lt: dayAgo },
        OR: notCheckedSince(SLOW_RECHECK_MS),
      },
      {
        status: RampStatus.FAILED,
        completedAt: { gte: dayAgo },
        OR: notCheckedSince(FAILED_RECHECK_MS),
      },
    ],
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
