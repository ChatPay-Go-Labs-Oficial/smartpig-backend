import { Injectable, Logger } from '@nestjs/common';
import {
  OfframpTransaction,
  OnrampTransaction,
  Prisma,
  RampDirection,
  RampEventSource,
  RampStatus,
} from '@prisma/client';
import { PrismaService } from '../infra/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  canTransitionRamp,
  isFailedRampStatus,
  isFinalRampStatus,
  RampFailureCode,
} from './ramp-status';

/**
 * Unidade do `amountUsdc` gravado em cada direção. O onramp guarda o
 * `receiver_amount` da cotação da BlindPay, em centavos; o offramp guarda o
 * valor do DTO, em micro-USDC. Quem mostra o valor divide por estas escalas.
 */
export const ONRAMP_USDC_SCALE = 100;
export const OFFRAMP_USDC_SCALE = 1_000_000;

type Kind = 'onramp' | 'offramp';

export interface RampTransition {
  status: RampStatus;
  source: RampEventSource;
  /** Gravado quando o estado novo é falha ou estorno. */
  failureCode?: RampFailureCode | null;
  /** Aviso que trouxe a mudança (ramp_webhook_events.id). */
  webhookEventId?: string | null;
  /** Ação de administração que trouxe a mudança (admin_actions.id). */
  adminActionId?: string | null;
}

/**
 * Toda mudança de estado de depósito e saque passa por aqui: aviso,
 * sincronização, app, conciliação e conferência manual. Aplica a regra que impede o estado de
 * voltar atrás, grava o motivo da falha e a trilha na mesma transação do
 * banco, e manda a notificação de conclusão ou falha.
 */
@Injectable()
export class RampTransitionsService {
  private readonly logger = new Logger(RampTransitionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  deposit(
    txn: OnrampTransaction,
    change: RampTransition,
  ): Promise<OnrampTransaction> {
    return this.apply('onramp', txn, change, {});
  }

  /** `extra`: o que muda junto com o estado (ex.: o id do saque no provedor). */
  withdrawal(
    txn: OfframpTransaction,
    change: RampTransition,
    extra: Prisma.OfframpTransactionUpdateManyMutationInput = {},
  ): Promise<OfframpTransaction> {
    return this.apply('offramp', txn, change, extra);
  }

  /** Primeira linha da trilha, gravada junto com a criação da transação. */
  recordCreated(
    tx: Prisma.TransactionClient,
    kind: Kind,
    txn: { id: string; status: RampStatus },
  ) {
    return tx.rampStatusEvent.create({
      data: {
        direction: directionOf(kind),
        transactionId: txn.id,
        fromStatus: null,
        toStatus: txn.status,
        source: RampEventSource.APP,
      },
    });
  }

  private async apply<
    T extends {
      id: string;
      userId: string;
      status: RampStatus;
      failureCode?: string | null;
      amountUsdc?: Prisma.Decimal | null;
    },
  >(
    kind: Kind,
    txn: T,
    change: RampTransition,
    extra: Record<string, unknown>,
  ): Promise<T> {
    let current = txn;
    // A gravação confere o estado lido. Se outro caminho mudou no meio,
    // relê e decide de novo.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!canTransitionRamp(current.status, change.status)) {
        if (current.status !== change.status) {
          this.logger.warn(
            `${label(kind)} ${current.id}: ${current.status} → ${change.status} ignorado (${change.source})`,
          );
        }
        return current;
      }

      const data = {
        ...extra,
        status: change.status,
        ...(isFinalRampStatus(change.status)
          ? { completedAt: new Date() }
          : {}),
        ...(isFailedRampStatus(change.status)
          ? { failureCode: failureCodeFor(current.failureCode, change) }
          : {}),
        // Concluída depois de uma falha: o motivo da falha deixa de valer.
        ...(change.status === RampStatus.COMPLETED
          ? { failureCode: null }
          : {}),
      };
      const from = current.status;
      const moved = await this.prisma.$transaction(async (tx) => {
        const where = { id: current.id, status: from };
        const { count } =
          kind === 'onramp'
            ? await tx.onrampTransaction.updateMany({ where, data })
            : await tx.offrampTransaction.updateMany({ where, data });
        if (count === 0) return false;
        await tx.rampStatusEvent.create({
          data: {
            direction: directionOf(kind),
            transactionId: current.id,
            fromStatus: from,
            toStatus: change.status,
            source: change.source,
            webhookEventId: change.webhookEventId ?? null,
            adminActionId: change.adminActionId ?? null,
          },
        });
        return true;
      });

      const fresh = await this.reload<T>(kind, current.id);
      if (moved) {
        this.logger.log(
          `${label(kind)} ${current.id}: ${from} → ${change.status} (${change.source})`,
        );
        await this.notify(kind, current, change.status);
        return fresh ?? current;
      }
      if (!fresh) return current;
      current = fresh;
    }
    return current;
  }

  private async reload<T>(kind: Kind, id: string): Promise<T | null> {
    const row =
      kind === 'onramp'
        ? await this.prisma.onrampTransaction.findUnique({ where: { id } })
        : await this.prisma.offrampTransaction.findUnique({ where: { id } });
    return row as T | null;
  }

  /**
   * Push de conclusão ou falha, só na chegada a um estado final e depois de o
   * estado estar gravado. O dedupeKey garante um único push mesmo que dois
   * caminhos vejam a mesma mudança. Estorno conta como falha para a pessoa:
   * o dinheiro voltou e a operação não aconteceu.
   */
  private async notify(
    kind: Kind,
    txn: { id: string; userId: string; amountUsdc?: Prisma.Decimal | null },
    next: RampStatus,
  ): Promise<void> {
    const outcome =
      next === RampStatus.COMPLETED
        ? 'COMPLETED'
        : isFailedRampStatus(next)
          ? 'FAILED'
          : null;
    if (!outcome) return;

    const prefix = kind === 'onramp' ? 'ONRAMP' : 'OFFRAMP';
    const scale = kind === 'onramp' ? ONRAMP_USDC_SCALE : OFFRAMP_USDC_SCALE;
    await this.notifications.notify({
      userId: txn.userId,
      type: `${prefix}_${outcome}`,
      dedupeKey: `${kind}:${txn.id}:${outcome}`,
      data: { [`${kind}Id`]: txn.id },
      details: { amount: txn.amountUsdc?.div(scale), asset: 'USDC' },
    });
  }
}

/**
 * O motivo mais específico fica: o estorno que chega depois da recusa do
 * banco, sem detalhe, não apaga o motivo que já estava gravado.
 */
function failureCodeFor(
  previous: string | null | undefined,
  change: RampTransition,
): string {
  const incoming = change.failureCode ?? 'PROVIDER_FAILED';
  return incoming === 'PROVIDER_FAILED' && previous ? previous : incoming;
}

function directionOf(kind: Kind): RampDirection {
  return kind === 'onramp' ? RampDirection.DEPOSIT : RampDirection.WITHDRAW;
}

function label(kind: Kind): string {
  return kind === 'onramp' ? 'Depósito' : 'Saque';
}
