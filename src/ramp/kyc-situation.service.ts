import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../infra/prisma/prisma.service';
import { BlindPayKycProvider } from './providers/blindpay-kyc.provider';
import { EtherfuseKycService } from './etherfuse-kyc.service';
import type { KycFileLink } from './providers/kyc-provider';
import type { KycFileItem } from './kyc-files';
import { receiverWhere } from './kyc-receiver';
import {
  kycSituationOf,
  notStartedSituation,
  type KycSituation,
  type LocalKycFacts,
} from './kyc-situation';
import { getRampRail } from './ramp-rail-validation';
import type { RampProvider } from './ramp-capabilities.service';

/** O que o banco sabe de cada cadastro para montar a situação. */
const FACTS_INCLUDE = {
  bankAccounts: { select: { id: true }, take: 1 },
  blockchainWallets: { select: { id: true }, take: 1 },
  kycAttempts: {
    select: { createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: 1,
  },
} satisfies Prisma.BlindPayReceiverInclude;

type ReceiverWithFacts = Prisma.BlindPayReceiverGetPayload<{
  include: typeof FACTS_INCLUDE;
}>;

/**
 * O cadastro em formato neutro (peça 1c): a situação em cada país, igual para
 * qualquer provedor, e o pedido de informação e o link da foto pela interface
 * de provedor. O cadastro de cada país é da BlindPay; no México, a Etherfuse
 * tem o seu, só quando a pessoa precisa (peça 1d), consultado com o provedor.
 */
@Injectable()
export class KycSituationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly blindpay: BlindPayKycProvider,
    private readonly etherfuse: EtherfuseKycService,
  ) {}

  /**
   * A situação num país, consultando o provedor na hora. Sem provedor, o
   * cadastro do país; com `etherfuse`, o da Etherfuse no México.
   */
  async getSituation(
    userId: string,
    country: string,
    provider?: string,
  ): Promise<KycSituation> {
    const rail = getRampRail(country);
    if (provider && provider !== this.blindpay.id) {
      if (provider !== 'etherfuse' || rail.country !== 'MX') {
        throw new BadRequestException({
          statusCode: 400,
          code: 'RAMP_ROUTE_UNAVAILABLE',
          message: 'Provedor indisponível neste país.',
        });
      }
      return this.etherfuse.getSituation(userId);
    }
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId_country: { userId, country: rail.country } },
      include: FACTS_INCLUDE,
    });
    if (!receiver) return notStartedSituation(rail.country);
    const state = await this.blindpay.getState(receiver);
    return kycSituationOf(localFacts(receiver, this.blindpay.id), state);
  }

  /**
   * Os cadastros da conta em todos os países, com a última situação guardada,
   * sem consultar o provedor: é o que a troca de país mostra.
   */
  async listSituations(userId: string): Promise<KycSituation[]> {
    const receivers = await this.prisma.blindPayReceiver.findMany({
      where: { userId },
      include: FACTS_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return receivers.map((receiver) =>
      kycSituationOf(
        localFacts(receiver, this.blindpay.id),
        this.blindpay.storedState(receiver),
      ),
    );
  }

  /** O pedido de informação aberto (rota de hoje, no formato que o app lê). */
  async getInfoRequest(userId: string, country?: string): Promise<unknown> {
    return this.blindpay.getInfoRequest(
      await this.requireReceiver(userId, country),
    );
  }

  /** Link temporário de um arquivo do próprio cadastro (peça 1b). */
  async fileLink(
    userId: string,
    item: KycFileItem,
    country?: string,
  ): Promise<KycFileLink> {
    return this.blindpay.fileLink(
      await this.requireReceiver(userId, country),
      item,
    );
  }

  private async requireReceiver(userId: string, country?: string) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, userId, country),
    });
    if (!receiver) {
      throw new NotFoundException('Receiver not found for this user');
    }
    return receiver;
  }
}

function localFacts(
  receiver: ReceiverWithFacts,
  provider: RampProvider,
): LocalKycFacts {
  return {
    country: receiver.country,
    provider,
    createdAt: receiver.createdAt,
    lastResubmittedAt: receiver.kycAttempts[0]?.createdAt ?? null,
    rfiAnsweredAt: receiver.rfiAnsweredAt,
    hasPayoutAccount: receiver.bankAccounts.length > 0,
    hasWallet: receiver.blockchainWallets.length > 0,
  };
}
