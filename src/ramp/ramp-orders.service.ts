import {
  requiresWalletDeclaration,
  declarationRequired,
} from '../blindpay/wallet-compliance';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  BlindPayKycStatus,
  Prisma,
  RampDirection,
  RampEventSource,
  RampStatus,
  type BlindPayBankAccount,
  type BlindPayReceiver,
  type EtherfuseAccount,
  type OfframpTransaction,
  type OnrampTransaction,
  type RampQuote,
  type RampRouteConfig,
} from '@prisma/client';
import { PrismaService } from '../infra/prisma/prisma.service';
import { BlindPayService } from '../blindpay/blindpay.service';
import type { BlindPayPayerRules } from '../blindpay/dto/blindpay.dto';
import { RampService } from './ramp.service';
import {
  RampCapabilitiesService,
  assertRouteLimits,
} from './ramp-capabilities.service';
import {
  BlindPayRampProvider,
  RAMP_QUOTE_USED,
} from './providers/blindpay-ramp.provider';
import {
  EtherfuseRampProvider,
  depositState,
} from './providers/etherfuse-ramp.provider';
import {
  EtherfuseKycService,
  type ReadyEtherfuseAccount,
} from './etherfuse-kyc.service';
import type { EtherfuseOrder } from '../etherfuse-api/etherfuse-api.types';
import { RampTransitionsService } from './ramp-transitions.service';
import { TrustlinesService } from '../wallets/trustlines.service';
import {
  StellarService,
  StellarSubmissionUncertainError,
} from '../wallets/stellar.service';
import { receiverWhere } from './kyc-receiver';
import type {
  ProviderDepositState,
  ProviderWithdrawalState,
  RampProviderAdapter,
} from './providers/ramp-provider';
import {
  buildPayerRules,
  findRailForRowCurrency,
  getRampRail,
  railError,
  railForBankAccountType,
  resolveFiatAmount,
  type PayerRulesInput,
  type PaymentInstructions,
  type ResolvedFiatAmount,
} from './ramp-rail-validation';
import type { RampRail } from './ramp-rails';
import {
  isFailedRampStatus,
  isFinalRampStatus,
  mapEtherfuseOrderStatus,
  toNeutralStatus,
  type NeutralRampStatus,
} from './ramp-status';
import type {
  DepositQuoteDto,
  WithdrawalQuoteDto,
} from './dto/ramp-orders.dto';

/** Resultado da conferência manual de uma operação. */
export interface ManualReconcileResult {
  direction: RampDirection;
  id: string;
  provider: string;
  /** Nosso estado antes da conferência. */
  before: RampStatus;
  /** O que o provedor diz agora, no nosso vocabulário. */
  atProvider: RampStatus;
  /**
   * Nosso estado depois. Igual ao do provedor, ou o de antes quando a regra
   * não deixa mudar (estado final não volta atrás).
   */
  after: RampStatus;
  changed: boolean;
}

/**
 * Cotação já usada no provedor: leituras do depósito gravado pelo outro toque,
 * e a espera entre elas.
 */
const USED_QUOTE_READS = 4;
const USED_QUOTE_WAIT_MS = 250;

/** Cadastro que libera depósito e saque. */
const APPROVED_KYC: ReadonlySet<BlindPayKycStatus> = new Set([
  BlindPayKycStatus.APPROVED,
  BlindPayKycStatus.APPROVED_RFI,
]);

/** Nomes de campo do pagador no formato de hoje → nas rotas neutras. */
const PAYER_FIELD_NAMES: Record<string, string> = {
  'psePayer.phone': 'payerPhone',
  'psePayer.bankCode': 'payerBankCode',
};

export interface RampQuoteResponse {
  id: string;
  direction: 'deposit' | 'withdrawal';
  country: string;
  provider: string;
  method: string;
  fiatCurrency: string;
  wholeUnitOnly: boolean;
  /** Depósito: quanto a pessoa paga. Saque: quanto chega na conta. */
  fiatAmount: string;
  /** Depósito: quanto chega na carteira. Saque: quanto sai dela. */
  usdAmount: string;
  /** Moeda local por dólar. */
  exchangeRate: { commercial: string; applied: string };
  fees: { providerUsd: string; pigfiUsd: string };
  /** Em dólar e, aproximado pelo câmbio desta cotação, na moeda local. */
  limits: { minUsd: string; maxUsd: string; minFiat: string; maxFiat: string };
  expiresAt: string;
}

export interface RampOrderResponse {
  id: string;
  direction: 'deposit' | 'withdrawal';
  status: NeutralRampStatus;
  country: string | null;
  method: string | null;
  fiatCurrency: string;
  fiatAmount: string | null;
  usdAmount: string | null;
  /** Depósito, enquanto espera o pagamento. */
  paymentInstructions: PaymentInstructions | null;
  /** Saque, enquanto espera a assinatura. */
  signing: { delegationXdr: string; trustlineXdr: string | null } | null;
  /** Saque, como o provedor manda (ex.: "30 min"). */
  estimatedArrival: string | null;
  failure: { code: string } | null;
  createdAt: string;
  completedAt: string | null;
}

/**
 * Depósito e saque no formato neutro: o app não sabe qual provedor atende
 * nem recebe identificador dele. Cotação guardada aqui, para a criação usar
 * exatamente a que a pessoa viu. As rotas de hoje seguem no RampService.
 */
@Injectable()
export class RampOrdersService {
  private readonly logger = new Logger(RampOrdersService.name);
  /** Depósitos a resgatar já avisados no log, enquanto o servidor está no ar. */
  private readonly warnedAwaitingClaim = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly capabilities: RampCapabilitiesService,
    private readonly ramp: RampService,
    private readonly blindpay: BlindPayService,
    private readonly blindpayProvider: BlindPayRampProvider,
    private readonly etherfuseProvider: EtherfuseRampProvider,
    private readonly etherfuseKyc: EtherfuseKycService,
    private readonly transitions: RampTransitionsService,
    private readonly trustlines: TrustlinesService,
    private readonly stellar: StellarService,
  ) {}

  // ─── Depósito ─────────────────────────────────────────────────────────────

  async quoteDeposit(
    userId: string,
    dto: DepositQuoteDto,
  ): Promise<RampQuoteResponse> {
    const provider = this.providerFor(dto.provider);
    const receiver = await this.approvedReceiver(userId, dto.country);
    const rail = getRampRail(receiver.country);
    const route = await this.capabilities.assertAvailable(
      userId,
      rail.country,
      RampDirection.DEPOSIT,
      provider.id,
    );
    const wallet = this.latestWallet(receiver);
    if (provider.id === 'blindpay' && requiresWalletDeclaration(rail.country)) {
      await this.blindpay.assertWalletDeclaration(
        receiver.blindpayReceiverId,
        wallet.address,
        this.blindpayProvider.network,
        wallet.blindpayWalletId,
      );
    }
    const amount = this.depositAmount(rail, dto);
    const payerRules = await this.payerRules(rail, receiver, userId, dto);
    const etherfuse = await this.readyEtherfuse(provider, userId);

    const quote = await this.call(provider, () =>
      provider.quoteDeposit({
        rail,
        walletRef: etherfuse?.walletAccountId ?? wallet.blindpayWalletId,
        amount,
        payerRules,
        bankAccountRef: etherfuse?.bankAccountId,
        customerRef: etherfuse?.organizationId,
      }),
    );
    assertRouteLimits(route, quote.usdCents);

    const saved = await this.prisma.rampQuote.create({
      data: {
        userId,
        direction: RampDirection.DEPOSIT,
        provider: provider.id,
        country: rail.country,
        providerQuoteId: quote.quoteRef,
        blockchainWalletId: wallet.id,
        fiatCurrency: rail.currency,
        fiatAmount: quote.fiatMinor,
        usdAmount: quote.usdCents,
        commercialRate: quote.commercialRate,
        appliedRate: quote.appliedRate,
        providerFeeUsd: quote.providerFeeUsdCents,
        partnerFeeUsd: quote.partnerFeeUsdCents,
        expiresAt: quote.expiresAt,
      },
    });
    return this.toQuoteResponse(saved, rail, route);
  }

  async createDeposit(
    userId: string,
    quoteId: string,
  ): Promise<RampOrderResponse> {
    const quote = await this.ownQuote(userId, quoteId, RampDirection.DEPOSIT);
    const existing = await this.prisma.onrampTransaction.findUnique({
      where: { rampQuoteId: quote.id },
    });
    if (existing) return this.toDepositResponse(existing);
    this.assertNotExpired(quote);

    const provider = this.providerFor(quote.provider);
    const receiver = await this.approvedReceiver(userId, quote.country);
    const rail = getRampRail(receiver.country);
    await this.capabilities.assertAvailable(
      userId,
      rail.country,
      RampDirection.DEPOSIT,
      provider.id,
    );
    const walletId = quote.blockchainWalletId;
    if (!walletId) {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_WALLET_MISSING',
        message: 'A carteira do cadastro não foi encontrada.',
      });
    }

    if (provider.id === 'blindpay' && requiresWalletDeclaration(rail.country)) {
      const wallet = receiver.blockchainWallets.find((w) => w.id === walletId);
      if (!wallet) throw declarationRequired();
      await this.blindpay.assertWalletDeclaration(
        receiver.blindpayReceiverId,
        wallet.address,
        this.blindpayProvider.network,
        wallet.blindpayWalletId,
      );
    }
    const etherfuse = await this.readyEtherfuse(provider, userId);
    if (etherfuse) {
      await this.assertReceivesUsdc(userId, etherfuse.walletAddress);
    }
    let deposit: Awaited<ReturnType<RampProviderAdapter['createDeposit']>>;
    try {
      deposit = await this.call(provider, () =>
        provider.createDeposit({
          rail,
          quoteRef: quote.providerQuoteId,
          customerRef: etherfuse?.organizationId,
        }),
      );
    } catch (err) {
      // Cada cotação vale um pedido no provedor. Recusada por já ter sido
      // usada, ela é do outro toque, que pode estar gravando o depósito agora:
      // volta o dele. Sem ele, a resposta da primeira chamada se perdeu: o
      // pedido é achado entre os do cliente e gravado agora, com a instrução
      // de pagamento.
      if (!isQuoteUsed(err)) throw err;
      const row = await this.depositOfQuote(quote.id);
      if (row) return this.toDepositResponse(row);
      const found =
        provider.id === this.blindpayProvider.id
          ? await this.call(provider, () =>
              this.blindpayProvider.findDeposit({
                rail,
                quoteRef: quote.providerQuoteId,
                customerRef: receiver.blindpayReceiverId,
              }),
            )
          : null;
      if (!found) {
        this.logger.warn(
          `Cotação ${quote.id} já usada no provedor, sem depósito achado`,
        );
        throw err;
      }
      this.logger.warn(
        `Cotação ${quote.id} já usada: depósito ${found.depositRef} achado no provedor`,
      );
      deposit = found;
    }
    const instructions = withSourceClabe(deposit.instructions, etherfuse);
    if (!instructions) {
      this.logger.warn(
        `Depósito ${deposit.depositRef} sem instrução de pagamento na criação`,
      );
    }

    const txn = await this.createOnce(
      () =>
        this.prisma.onrampTransaction.findUnique({
          where: { rampQuoteId: quote.id },
        }),
      () =>
        this.prisma.$transaction(async (tx) => {
          const row = await tx.onrampTransaction.create({
            data: {
              idempotencyKey: `onramp-${quote.id}`,
              userId,
              receiverId: receiver.id,
              blockchainWalletId: walletId,
              // O pedido da Etherfuse nasce com o id da cotação.
              blindpayPayinId: etherfuse ? null : deposit.depositRef,
              etherfuseOrderId: etherfuse ? deposit.depositRef : null,
              blindpayQuoteId: etherfuse ? null : quote.providerQuoteId,
              fiatCurrency: quote.fiatCurrency,
              amountBrl: quote.fiatAmount,
              amountUsdc: quote.usdAmount,
              pixCode: deposit.pixCode,
              paymentInstructions: instructions ?? Prisma.DbNull,
              // O depósito acabou de nascer: ninguém pagou ainda.
              status: isFinalRampStatus(deposit.status)
                ? deposit.status
                : RampStatus.AWAITING_PAYMENT,
              provider: provider.id,
              rampQuoteId: quote.id,
            },
          });
          await this.transitions.recordCreated(tx, 'onramp', row);
          return row;
        }),
    );
    return this.toDepositResponse(txn);
  }

  async getDeposit(userId: string, id: string): Promise<RampOrderResponse> {
    let txn = await this.prisma.onrampTransaction.findFirst({
      where: { id, userId },
    });
    if (!txn) throw this.orderNotFound();
    if (!isFinalRampStatus(txn.status) && txn.etherfuseOrderId) {
      try {
        txn = await this.syncDeposit(txn, RampEventSource.SYNC);
      } catch (err) {
        this.logger.warn(`Depósito ${id}: falha ao conferir no provedor`, err);
      }
    } else if (!isFinalRampStatus(txn.status) && txn.blindpayPayinId) {
      try {
        txn = (await this.ramp.syncOnrampFromBlindPay(id, userId)) ?? txn;
      } catch (err) {
        // A consulta ao provedor falhou: devolve o que está gravado.
        this.logger.warn(`Depósito ${id}: falha ao conferir no provedor`, err);
      }
    }
    return this.toDepositResponse(txn);
  }

  // ─── Saque ────────────────────────────────────────────────────────────────

  async quoteWithdrawal(
    userId: string,
    dto: WithdrawalQuoteDto,
  ): Promise<RampQuoteResponse> {
    const provider = this.providerFor(dto.provider);
    const receiver = await this.approvedReceiver(userId, dto.country);
    const bankAccount = await this.bankAccountFor(receiver, dto.bankAccountId);
    const rail = railForBankAccountType(bankAccount.type);
    const route = await this.capabilities.assertAvailable(
      userId,
      rail.country,
      RampDirection.WITHDRAW,
      provider.id,
    );
    const usdCents = toMinor(dto.amountUsd);
    if (usdCents === 0) throw zeroAmount('amountUsd');
    // No saque, o valor em dólar já é conhecido: confere antes do provedor.
    assertRouteLimits(route, usdCents);
    const etherfuse = await this.readyEtherfuse(provider, userId);
    if (etherfuse) assertSameClabe(bankAccount, etherfuse);

    const quote = await this.call(provider, () =>
      provider.quoteWithdrawal({
        bankAccountRef:
          etherfuse?.bankAccountId ?? bankAccount.blindpayBankAccountId,
        usdCents,
        walletRef: etherfuse?.walletAccountId,
        customerRef: etherfuse?.organizationId,
      }),
    );

    const saved = await this.prisma.rampQuote.create({
      data: {
        userId,
        direction: RampDirection.WITHDRAW,
        provider: provider.id,
        country: rail.country,
        providerQuoteId: quote.quoteRef,
        bankAccountId: bankAccount.id,
        fiatCurrency: rail.currency,
        fiatAmount: quote.fiatMinor,
        usdAmount: quote.usdCents,
        commercialRate: quote.commercialRate,
        appliedRate: quote.appliedRate,
        providerFeeUsd: quote.providerFeeUsdCents,
        partnerFeeUsd: quote.partnerFeeUsdCents,
        expiresAt: quote.expiresAt,
      },
    });
    return this.toQuoteResponse(saved, rail, route);
  }

  async createWithdrawal(
    userId: string,
    quoteId: string,
  ): Promise<RampOrderResponse> {
    const quote = await this.ownQuote(userId, quoteId, RampDirection.WITHDRAW);
    const existing = await this.prisma.offrampTransaction.findUnique({
      where: { rampQuoteId: quote.id },
    });
    if (existing) {
      return this.toWithdrawalResponse(
        existing,
        existing.status === RampStatus.DELEGATION_NEEDED
          ? await this.blindpayProvider.trustlineXdrIfMissing(
              existing.senderWalletAddress,
            )
          : null,
      );
    }
    this.assertNotExpired(quote);

    const provider = this.providerFor(quote.provider);
    const receiver = await this.approvedReceiver(userId, quote.country);
    const bankAccount = await this.bankAccountFor(
      receiver,
      quote.bankAccountId ?? undefined,
    );
    const rail = railForBankAccountType(bankAccount.type);
    await this.capabilities.assertAvailable(
      userId,
      rail.country,
      RampDirection.WITHDRAW,
      provider.id,
    );
    const etherfuse = await this.readyEtherfuse(provider, userId);
    if (etherfuse) assertSameClabe(bankAccount, etherfuse);
    // Na Etherfuse, a carteira registrada no cadastro dela.
    const senderAddress =
      etherfuse?.walletAddress ?? this.latestWallet(receiver).address;

    if (provider.id === 'blindpay' && requiresWalletDeclaration(rail.country)) {
      const wallet = this.latestWallet(receiver);
      await this.blindpay.assertWalletDeclaration(
        receiver.blindpayReceiverId,
        senderAddress,
        this.blindpayProvider.network,
        wallet.blindpayWalletId,
      );
    }
    const signing = await this.call(provider, () =>
      provider.prepareWithdrawal({
        quoteRef: quote.providerQuoteId,
        senderAddress,
        customerRef: etherfuse?.organizationId,
      }),
    );

    const txn = await this.createOnce(
      () =>
        this.prisma.offrampTransaction.findUnique({
          where: { rampQuoteId: quote.id },
        }),
      () =>
        this.prisma.$transaction(async (tx) => {
          const row = await tx.offrampTransaction.create({
            data: {
              idempotencyKey: `offramp-${quote.id}`,
              userId,
              receiverId: receiver.id,
              bankAccountId: bankAccount.id,
              blindpayQuoteId: quote.providerQuoteId,
              // Milionésimos de dólar, como no saque de hoje.
              amountUsdc: quote.usdAmount.mul(10_000),
              fiatCurrency: quote.fiatCurrency,
              amountBrl: quote.fiatAmount,
              senderWalletAddress: senderAddress,
              unsignedDelegationXdr: signing.delegationXdr,
              status: RampStatus.DELEGATION_NEEDED,
              provider: provider.id,
              rampQuoteId: quote.id,
            },
          });
          await this.transitions.recordCreated(tx, 'offramp', row);
          return row;
        }),
    );
    return this.toWithdrawalResponse(txn, signing.trustlineXdr);
  }

  async signWithdrawal(
    userId: string,
    id: string,
    signedXdr: string,
  ): Promise<RampOrderResponse> {
    const txn = await this.ownWithdrawal(userId, id);
    this.assertNotExpiredWithdrawal(txn);
    // Envio anterior sem resultado: confere na rede antes de aceitar outro.
    if (isSending(txn)) {
      return this.toWithdrawalResponse(await this.settleWithdrawalSend(txn));
    }
    const provider = this.providerFor(txn.provider);
    if (provider.id === this.etherfuseProvider.id) {
      return this.toWithdrawalResponse(
        await this.sendEtherfuseWithdrawal(txn, provider, signedXdr),
      );
    }
    let updated: OfframpTransaction;
    try {
      updated = await this.ramp.submitOfframp(id, userId, {
        userId,
        signedDelegationHash: signedXdr,
      });
    } catch (err) {
      // Sem resposta da BlindPay, o envio fica marcado: "processando" até a
      // conferência, como na Etherfuse.
      const after = await this.reloadWithdrawal(id);
      if (isSending(after)) return this.toWithdrawalResponse(after);
      throw provider.translateError(err);
    }
    return this.toWithdrawalResponse(updated);
  }

  /** Nova cotação e nova autorização, quando a anterior venceu. */
  async refreshWithdrawal(
    userId: string,
    id: string,
  ): Promise<RampOrderResponse> {
    const txn = await this.ownWithdrawal(userId, id);
    this.assertNotExpiredWithdrawal(txn);
    // Com um envio sem resultado, nada de cotação nova: a anterior pode ter
    // sido paga.
    if (isSending(txn)) {
      return this.toWithdrawalResponse(await this.settleWithdrawalSend(txn));
    }
    const provider = this.providerFor(txn.provider);
    if (provider.id === this.etherfuseProvider.id) {
      return this.toWithdrawalResponse(
        await this.call(provider, () =>
          this.refreshEtherfuseWithdrawal(txn, provider),
        ),
      );
    }
    await this.call(provider, () =>
      this.ramp.refreshOfframpDelegation(id, userId),
    );
    const trustlineXdr = await this.blindpayProvider.trustlineXdrIfMissing(
      txn.senderWalletAddress,
    );
    const refreshed = await this.ownWithdrawal(userId, id);
    return this.toWithdrawalResponse(refreshed, trustlineXdr);
  }

  async getWithdrawal(userId: string, id: string): Promise<RampOrderResponse> {
    let txn = await this.ownWithdrawal(userId, id);
    let estimatedArrival: string | null = null;
    if (isSending(txn)) {
      try {
        txn = await this.settleWithdrawalSend(txn);
      } catch (err) {
        this.logger.warn(`Saque ${id}: falha ao conferir o envio na rede`, err);
      }
    } else if (!isFinalRampStatus(txn.status) && txn.etherfuseOrderId) {
      try {
        txn = await this.syncWithdrawal(txn, RampEventSource.SYNC);
      } catch (err) {
        this.logger.warn(`Saque ${id}: falha ao conferir no provedor`, err);
      }
    } else if (!isFinalRampStatus(txn.status) && txn.blindpayPayoutId) {
      const provider = this.providerFor(txn.provider);
      try {
        const state = await provider.getWithdrawal({
          withdrawalRef: txn.blindpayPayoutId,
        });
        estimatedArrival = state.estimatedArrival;
        if (state.status !== txn.status) {
          txn = (await this.ramp.syncOfframpFromBlindPay(id, userId)) ?? txn;
        }
      } catch (err) {
        this.logger.warn(`Saque ${id}: falha ao conferir no provedor`, err);
      }
    }
    return this.toWithdrawalResponse(txn, null, estimatedArrival);
  }

  // ─── Conciliação ──────────────────────────────────────────────────────────

  /**
   * Confere com o provedor o depósito que não terminou e aplica pela mesma
   * regra dos avisos. Completa a instrução de pagamento que chegou atrasada.
   */
  reconcileDeposit(txn: OnrampTransaction): Promise<OnrampTransaction> {
    return this.syncDeposit(txn, RampEventSource.RECONCILIATION);
  }

  /** Confere com o provedor o saque que já saiu da carteira. */
  reconcileWithdrawal(txn: OfframpTransaction): Promise<OfframpTransaction> {
    return this.syncWithdrawal(txn, RampEventSource.RECONCILIATION);
  }

  /**
   * Conferência pedida pelo time, pela rota de administração: a mesma da
   * rotina, para uma operação, também em estado final (que a rotina não olha).
   * A mudança, se houver, segue a regra de sempre e entra na trilha como
   * MANUAL, ligada ao registro da ação. Nunca grava um estado escolhido à mão.
   */
  async reconcileManually(
    direction: RampDirection,
    id: string,
    adminActionId: string | null,
  ): Promise<ManualReconcileResult> {
    const deposit = direction === RampDirection.DEPOSIT;
    const txn = deposit
      ? await this.prisma.onrampTransaction.findUnique({ where: { id } })
      : await this.prisma.offrampTransaction.findUnique({ where: { id } });
    if (!txn) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'RAMP_TRANSACTION_NOT_FOUND',
        message: 'Operação não encontrada.',
      });
    }
    const provider = this.providerFor(txn.provider);
    let atProvider: RampStatus;
    let after: OnrampTransaction | OfframpTransaction;
    try {
      if (deposit) {
        const onramp = txn as OnrampTransaction;
        const read = await this.readDepositAtProvider(onramp);
        if (!read) throw notAtProvider();
        atProvider = read.state.status;
        after = await this.applyDepositState(
          onramp,
          read.state,
          RampEventSource.MANUAL,
          read.account,
          undefined,
          adminActionId,
        );
      } else {
        const offramp = txn as OfframpTransaction;
        const state = await this.readWithdrawalAtProvider(offramp);
        if (!state) throw notAtProvider();
        atProvider = state.status;
        after = await this.transitions.withdrawal(offramp, {
          status: state.status,
          source: RampEventSource.MANUAL,
          failureCode: state.failureCode,
          adminActionId,
        });
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw provider.translateError(err);
    }
    const data = { reconciledAt: new Date() };
    await (deposit
      ? this.prisma.onrampTransaction.update({ where: { id }, data })
      : this.prisma.offrampTransaction.update({ where: { id }, data }));
    return {
      direction,
      id,
      provider: provider.id,
      before: txn.status,
      atProvider,
      after: after.status,
      changed: after.status !== txn.status,
    };
  }

  /**
   * Aviso de pedido da Etherfuse. O saque só é achado depois do envio (o
   * pedido nasce antes, na criação); antes disso, o aviso não muda nada.
   */
  async applyEtherfuseOrder(
    order: EtherfuseOrder,
    webhookEventId?: string,
  ): Promise<void> {
    const deposit = await this.prisma.onrampTransaction.findUnique({
      where: { etherfuseOrderId: order.id },
    });
    if (deposit) {
      const account = await this.etherfuseKyc.findAccount(deposit.userId);
      await this.applyDepositState(
        deposit,
        depositState(order),
        RampEventSource.WEBHOOK,
        account,
        webhookEventId,
      );
      return;
    }
    const withdrawal = await this.prisma.offrampTransaction.findUnique({
      where: { etherfuseOrderId: order.id },
    });
    if (withdrawal) {
      const mapped = mapEtherfuseOrderStatus(order.status, 'withdrawal');
      await this.transitions.withdrawal(withdrawal, {
        status: mapped.status,
        source: RampEventSource.WEBHOOK,
        failureCode: mapped.failureCode,
        webhookEventId,
      });
      return;
    }
    // Saque ainda sem assinatura, ou depósito que ainda não foi gravado (o
    // aviso "created" pode chegar antes da resposta da criação).
    this.logger.log(
      `Aviso do pedido ${order.id} (${order.status}) sem transação no banco: ignorado`,
    );
  }

  /** Consulta o depósito no provedor e aplica pela regra dos avisos. */
  private async syncDeposit(
    txn: OnrampTransaction,
    source: RampEventSource,
  ): Promise<OnrampTransaction> {
    const read = await this.readDepositAtProvider(txn);
    if (!read) return txn;
    return this.applyDepositState(txn, read.state, source, read.account);
  }

  /** Estado do depósito no provedor; null se ele ainda não existe lá. */
  private async readDepositAtProvider(txn: OnrampTransaction): Promise<{
    state: ProviderDepositState;
    account: EtherfuseAccount | null;
  } | null> {
    const rail = findRailForRowCurrency(txn);
    const ref = txn.blindpayPayinId ?? txn.etherfuseOrderId;
    if (!ref || !rail) return null;
    const provider = this.providerFor(txn.provider);
    const account = await this.etherfuseCustomer(provider, txn.userId);
    const state = await provider.getDeposit({
      rail,
      depositRef: ref,
      customerRef: account?.organizationId,
    });
    return { state, account };
  }

  /** Completa a instrução de pagamento que chegou atrasada e muda o estado. */
  private async applyDepositState(
    txn: OnrampTransaction,
    state: ProviderDepositState,
    source: RampEventSource,
    account: EtherfuseAccount | null,
    webhookEventId?: string,
    adminActionId?: string | null,
  ): Promise<OnrampTransaction> {
    if (
      txn.paymentInstructions == null &&
      state.instructions &&
      !isFinalRampStatus(state.status)
    ) {
      await this.prisma.onrampTransaction.update({
        where: { id: txn.id },
        data: {
          paymentInstructions:
            withSourceClabe(state.instructions, account) ?? Prisma.DbNull,
        },
      });
    }
    if (state.awaitingClaim) this.warnAwaitingClaim(txn);
    return this.transitions.deposit(txn, {
      status: state.status,
      source,
      failureCode: state.failureCode,
      webhookEventId,
      adminActionId,
    });
  }

  /**
   * Depósito entregue como saldo a resgatar: a carteira não tinha o dólar
   * digital autorizado quando a entrega saiu. Nada resgata sozinho, e o saldo
   * volta ao parceiro se ninguém resgatar no prazo dele (48 h no sandbox). Um
   * aviso por depósito, para o time seguir o procedimento de operação parada.
   */
  private warnAwaitingClaim(txn: OnrampTransaction): void {
    if (this.warnedAwaitingClaim.has(txn.id)) return;
    this.warnedAwaitingClaim.add(txn.id);
    this.logger.warn(
      `Depósito ${txn.id} entregue como saldo a resgatar em nome da carteira ` +
        `(sem o dólar digital autorizado). Segue "processando" até alguém ` +
        `resgatar; ver o procedimento de operação parada.`,
    );
  }

  private async syncWithdrawal(
    txn: OfframpTransaction,
    source: RampEventSource,
  ): Promise<OfframpTransaction> {
    const state = await this.readWithdrawalAtProvider(txn);
    if (!state) return txn;
    return this.transitions.withdrawal(txn, {
      status: state.status,
      source,
      failureCode: state.failureCode,
    });
  }

  /** Estado do saque no provedor; null se ele ainda não existe lá. */
  private async readWithdrawalAtProvider(
    txn: OfframpTransaction,
  ): Promise<ProviderWithdrawalState | null> {
    const ref =
      txn.blindpayPayoutId ??
      txn.etherfuseOrderId ??
      (await this.recoverBlindPayPayout(txn));
    if (!ref) return null;
    const provider = this.providerFor(txn.provider);
    const account = await this.etherfuseCustomer(provider, txn.userId);
    return provider.getWithdrawal({
      withdrawalRef: ref,
      customerRef: account?.organizationId,
    });
  }

  /**
   * Saque da BlindPay que saiu da carteira sem o id dela gravado: a resposta
   * do envio e o aviso se perderam. A cotação vale um saque só e o acha entre
   * os do cliente; o id fica gravado, e a conferência segue pelo caminho de
   * sempre.
   */
  private async recoverBlindPayPayout(
    txn: OfframpTransaction,
  ): Promise<string | null> {
    if (
      txn.provider !== this.blindpayProvider.id ||
      !txn.blindpayQuoteId ||
      !txn.signedDelegationHash
    ) {
      return null;
    }
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { id: txn.receiverId },
      select: { blindpayReceiverId: true },
    });
    if (!receiver) return null;
    const payoutId = await this.blindpayProvider.findWithdrawalRef({
      quoteRef: txn.blindpayQuoteId,
      customerRef: receiver.blindpayReceiverId,
    });
    if (!payoutId) return null;
    await this.prisma.offrampTransaction.updateMany({
      where: { id: txn.id, blindpayPayoutId: null },
      data: { blindpayPayoutId: payoutId },
    });
    this.logger.warn(
      `Saque ${txn.id}: saque ${payoutId} achado na BlindPay pela cotação`,
    );
    return payoutId;
  }

  // ─── Saque pela Etherfuse ─────────────────────────────────────────────────

  /**
   * Envia o pagamento assinado (a tesouraria paga a taxa) e grava o pedido.
   * O pedido (o id da cotação) e a identidade da transação ficam gravados
   * antes do envio: se ele sair e o processo cair logo depois, a conciliação
   * confere na rede. Sem resposta da rede, o saque fica "processando" até a
   * conferência; recusado por ela, nada saiu e a pessoa pode tentar de novo.
   * O segundo toque, com o envio já feito, devolve o estado atual.
   */
  private async sendEtherfuseWithdrawal(
    txn: OfframpTransaction,
    provider: RampProviderAdapter,
    signedXdr: string,
  ): Promise<OfframpTransaction> {
    if (txn.status !== RampStatus.DELEGATION_NEEDED) return txn;
    if (!txn.blindpayQuoteId || !txn.unsignedDelegationXdr) {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_WITHDRAWAL_EXPIRED',
        message: 'Este saque expirou. Faça um novo.',
      });
    }
    const quoteRef = txn.blindpayQuoteId;
    const expectedXdr = txn.unsignedDelegationXdr;
    const txHash = this.stellar.transactionHash(expectedXdr);
    const sending = await this.claimSend(txn, txHash);
    if (!sending) return this.reloadWithdrawal(txn.id);
    try {
      await provider.submitWithdrawal({
        quoteRef,
        senderAddress: txn.senderWalletAddress,
        signedXdr,
        expectedXdr,
      });
    } catch (err) {
      if (err instanceof StellarSubmissionUncertainError) {
        this.logger.warn(
          `Saque ${txn.id}: a rede não respondeu ao envio ${txHash}; ` +
            `a conciliação confere`,
        );
        return sending;
      }
      await this.releaseSend(txn.id, txHash);
      throw provider.translateError(err);
    }
    return this.markSent(sending);
  }

  /**
   * Conferência de um envio sem resultado, pelo hash da transação do usuário.
   * Entrou e deu certo: o saque segue. Entrou com falha, ou o prazo dela
   * acabou sem ela entrar: nada saiu, e o saque volta a esperar a assinatura
   * (renovar e assinar de novo, ou expirar). Ainda no prazo: segue esperando.
   */
  async settleWithdrawalSend(
    txn: OfframpTransaction,
  ): Promise<OfframpTransaction> {
    if (!isSending(txn) || !txn.unsignedDelegationXdr) return txn;
    const xdr = txn.unsignedDelegationXdr;
    const outcome = await this.stellar.transactionOutcome(
      this.stellar.transactionHash(xdr),
    );
    if (outcome === 'success') return this.markSent(txn);
    if (outcome === 'failed' || this.stellar.transactionExpired(xdr)) {
      this.logger.warn(
        `Saque ${txn.id}: o envio não saiu (${outcome ?? 'fora do prazo'}); ` +
          `volta a esperar a assinatura`,
      );
      await this.releaseSend(txn.id, txn.signedDelegationHash);
      return this.reloadWithdrawal(txn.id);
    }
    return txn;
  }

  /** Marca o envio, se ninguém marcou antes e a cotação é a mesma. */
  private async claimSend(
    txn: OfframpTransaction,
    marker: string,
  ): Promise<OfframpTransaction | null> {
    const claimed = await this.prisma.offrampTransaction.updateMany({
      where: {
        id: txn.id,
        status: RampStatus.DELEGATION_NEEDED,
        signedDelegationHash: null,
        blindpayQuoteId: txn.blindpayQuoteId,
      },
      data: { signedDelegationHash: marker },
    });
    return claimed.count === 1
      ? { ...txn, signedDelegationHash: marker }
      : null;
  }

  /** Nada saiu da carteira: tira a marca do envio. */
  private async releaseSend(id: string, marker: string | null): Promise<void> {
    await this.prisma.offrampTransaction.updateMany({
      where: {
        id,
        status: RampStatus.DELEGATION_NEEDED,
        signedDelegationHash: marker,
      },
      data: { signedDelegationHash: null },
    });
  }

  /**
   * O envio entrou na rede. Na Etherfuse, o pedido nasce com o id da cotação;
   * na BlindPay, o id do saque chega pelo aviso dela.
   */
  private async markSent(txn: OfframpTransaction): Promise<OfframpTransaction> {
    const etherfuse = txn.provider === this.etherfuseProvider.id;
    const extra = etherfuse ? { etherfuseOrderId: txn.blindpayQuoteId } : {};
    const moved = await this.transitions.withdrawal(
      txn,
      { status: RampStatus.PROCESSING, source: RampEventSource.APP },
      extra,
    );
    if (!etherfuse || moved.etherfuseOrderId) return moved;
    // O dinheiro saiu da carteira: o pedido fica gravado para a conciliação.
    return this.prisma.offrampTransaction.update({
      where: { id: txn.id },
      data: extra,
    });
  }

  private async reloadWithdrawal(id: string): Promise<OfframpTransaction> {
    const txn = await this.prisma.offrampTransaction.findUnique({
      where: { id },
    });
    if (!txn) throw this.orderNotFound();
    return txn;
  }

  /** Nova cotação, novo pedido e novo envio a assinar. */
  private async refreshEtherfuseWithdrawal(
    txn: OfframpTransaction,
    provider: RampProviderAdapter,
  ): Promise<OfframpTransaction> {
    if (txn.status !== RampStatus.DELEGATION_NEEDED) return txn;
    const account = await this.etherfuseKyc.readyAccount(txn.userId);
    const quote = await provider.quoteWithdrawal({
      bankAccountRef: account.bankAccountId,
      usdCents: txn.amountUsdc.div(10_000).toNumber(),
      walletRef: account.walletAccountId,
      customerRef: account.organizationId,
    });
    const signing = await provider.prepareWithdrawal({
      quoteRef: quote.quoteRef,
      senderAddress: txn.senderWalletAddress,
      customerRef: account.organizationId,
    });
    // Com um envio marcado no meio, a cotação anterior pode ter sido paga.
    await this.prisma.offrampTransaction.updateMany({
      where: {
        id: txn.id,
        status: RampStatus.DELEGATION_NEEDED,
        signedDelegationHash: null,
      },
      data: {
        blindpayQuoteId: quote.quoteRef,
        unsignedDelegationXdr: signing.delegationXdr,
        amountBrl: quote.fiatMinor,
      },
    });
    return this.ownWithdrawal(txn.userId, txn.id);
  }

  /**
   * Saque que ninguém assinou no prazo. Nada saiu da carteira e nada existe
   * no provedor; a regra não deixa expirar o que já foi enviado.
   */
  expireWithdrawal(txn: OfframpTransaction): Promise<OfframpTransaction> {
    return this.transitions.withdrawal(txn, {
      status: RampStatus.EXPIRED,
      source: RampEventSource.RECONCILIATION,
    });
  }

  // ─── Regras ───────────────────────────────────────────────────────────────

  private providerFor(id?: string | null): RampProviderAdapter {
    if (!id || id === this.blindpayProvider.id) return this.blindpayProvider;
    if (id === this.etherfuseProvider.id) return this.etherfuseProvider;
    throw new BadRequestException({
      statusCode: 400,
      code: 'RAMP_ROUTE_UNAVAILABLE',
      message: 'Provedor indisponível.',
    });
  }

  /** Na Etherfuse, o cadastro dela pronto (carteira e CLABE registradas). */
  private readyEtherfuse(
    provider: RampProviderAdapter,
    userId: string,
  ): Promise<ReadyEtherfuseAccount | null> {
    return provider.id === this.etherfuseProvider.id
      ? this.etherfuseKyc.readyAccount(userId)
      : Promise.resolve(null);
  }

  /**
   * A Etherfuse paga em USDC na carteira registrada. Sem a moeda autorizada
   * na carteira, o pagamento fica "a resgatar" e o depósito não fecha. Antes
   * de criar o pedido, a pessoa autoriza a moeda, como no Swap: a resposta
   * 409 `TRUSTLINE_REQUIRED` traz o pedido de autorização já patrocinado.
   * Na rede principal a ativação da carteira já autoriza o USDC.
   */
  private async assertReceivesUsdc(
    userId: string,
    address: string | null,
  ): Promise<void> {
    const wallet = address
      ? await this.prisma.walletAccount.findFirst({
          where: { userId, stellarAddress: address, isActive: true },
          select: { id: true },
        })
      : null;
    if (!wallet) {
      this.logger.warn(
        `Carteira registrada na Etherfuse fora das carteiras da conta ${userId}`,
      );
      return;
    }
    const trustline = await this.trustlines.ensureTrustline({
      userId,
      walletAccountId: wallet.id,
      assetSymbol: 'USDC',
    });
    if (!trustline.required) return;
    throw new ConflictException({
      statusCode: 409,
      code: 'TRUSTLINE_REQUIRED',
      message: 'A carteira precisa autorizar o USDC antes do depósito.',
      details: {
        walletAccountId: wallet.id,
        assetSymbol: 'USDC',
        assetId: trustline.assetId,
        unsignedXdr: trustline.unsignedXdr,
      },
    });
  }

  /** O cliente na Etherfuse, para consultar o pedido. */
  private async etherfuseCustomer(
    provider: RampProviderAdapter,
    userId: string,
  ): Promise<EtherfuseAccount | null> {
    if (provider.id !== this.etherfuseProvider.id) return null;
    const account = await this.etherfuseKyc.findAccount(userId);
    if (!account) throw new Error('Cadastro Etherfuse ausente');
    return account;
  }

  /** O cadastro aprovado da conta no país do pedido (um por país). */
  private async approvedReceiver(userId: string, country: string) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, userId, country),
      include: {
        blockchainWallets: { orderBy: { createdAt: 'desc' } },
      },
    });
    if (!receiver || !APPROVED_KYC.has(receiver.kycStatus)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'RAMP_KYC_REQUIRED',
        message: 'O cadastro precisa estar aprovado.',
      });
    }
    return receiver;
  }

  private latestWallet(receiver: {
    blockchainWallets: {
      id: string;
      blindpayWalletId: string;
      address: string;
    }[];
  }) {
    const wallet = receiver.blockchainWallets[0];
    if (!wallet) {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_WALLET_MISSING',
        message: 'A carteira do cadastro não foi encontrada.',
      });
    }
    return wallet;
  }

  private async bankAccountFor(
    receiver: BlindPayReceiver,
    bankAccountId?: string,
  ) {
    const bankAccount = await this.prisma.blindPayBankAccount.findFirst({
      where: {
        receiverId: receiver.id,
        ...(bankAccountId ? { id: bankAccountId } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!bankAccount) {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_BANK_ACCOUNT_MISSING',
        message: 'A conta para o saque não foi encontrada.',
      });
    }
    return bankAccount;
  }

  /** Valor da cotação: em moeda local ou, alvo líquido, em dólar. */
  private depositAmount(
    rail: RampRail,
    dto: DepositQuoteDto,
  ): ResolvedFiatAmount {
    if (dto.amount != null && dto.amountUsd != null) {
      throw railError(
        'AMOUNT_AMBIGUOUS',
        'Informe amount ou amountUsd, não os dois.',
        { amountUsd: 'Use apenas amount.' },
      );
    }
    const field = dto.amountUsd != null ? 'amountUsd' : 'amount';
    const raw = dto.amountUsd ?? dto.amount;
    if (raw != null && toMinor(raw) === 0) throw zeroAmount(field);
    return resolveFiatAmount(
      rail,
      dto.amountUsd != null
        ? { amountUsd: toMinor(dto.amountUsd) }
        : dto.amount != null
          ? { amountFiat: toMinor(dto.amount) }
          : {},
    );
  }

  /**
   * Pagador a partir do cadastro: na Argentina, o CUIT da pessoa; na
   * Colômbia, nome, documento e e-mail, com o telefone e o banco do app.
   */
  private async payerRules(
    rail: RampRail,
    receiver: BlindPayReceiver,
    userId: string,
    dto: DepositQuoteDto,
  ): Promise<BlindPayPayerRules | undefined> {
    let input: PayerRulesInput = {};
    if (rail.payerRules === 'transfers') {
      input = { transfersPayer: { allowedTaxId: receiver.taxId ?? '' } };
    } else if (rail.payerRules === 'pse') {
      input = {
        psePayer: {
          fullName: receiver.name,
          documentType: 'CC',
          documentNumber: receiver.taxId ?? '',
          email: await this.emailFor(userId, receiver),
          phone: dto.payerPhone ?? '',
          bankCode: dto.payerBankCode ?? '',
        },
      };
    } else if (dto.payerPhone != null || dto.payerBankCode != null) {
      throw railError(
        'PAYER_RULES_MISMATCH',
        `Pagamentos de ${rail.country} não usam dados de pagador.`,
      );
    }
    try {
      return buildPayerRules(rail, input);
    } catch (err) {
      throw renamePayerFields(err);
    }
  }

  private async emailFor(
    userId: string,
    receiver: BlindPayReceiver,
  ): Promise<string> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    if (user?.email?.trim()) return user.email.trim();
    const customer = await this.blindpay.getReceiver(
      receiver.blindpayReceiverId,
    );
    return customer.email ?? '';
  }

  private async ownQuote(
    userId: string,
    quoteId: string,
    direction: RampDirection,
  ): Promise<RampQuote> {
    const quote = await this.prisma.rampQuote.findFirst({
      where: { id: quoteId, userId, direction },
    });
    if (!quote) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'RAMP_QUOTE_NOT_FOUND',
        message: 'Cotação não encontrada.',
      });
    }
    return quote;
  }

  private assertNotExpired(quote: RampQuote): void {
    if (quote.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_QUOTE_EXPIRED',
        message: 'A cotação venceu. Faça uma nova.',
      });
    }
  }

  private async ownWithdrawal(
    userId: string,
    id: string,
  ): Promise<OfframpTransaction> {
    const txn = await this.prisma.offrampTransaction.findFirst({
      where: { id, userId },
    });
    if (!txn) throw this.orderNotFound();
    return txn;
  }

  /** Assinar ou renovar depois do prazo: a pessoa começa um saque novo. */
  private assertNotExpiredWithdrawal(txn: OfframpTransaction): void {
    if (txn.status === RampStatus.EXPIRED) {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_WITHDRAWAL_EXPIRED',
        message: 'Este saque expirou. Faça um novo.',
      });
    }
  }

  private orderNotFound(): NotFoundException {
    return new NotFoundException({
      statusCode: 404,
      code: 'RAMP_ORDER_NOT_FOUND',
      message: 'Operação não encontrada.',
    });
  }

  /** O depósito gravado pela cotação, esperando um pouco pelo outro toque. */
  private async depositOfQuote(
    quoteId: string,
  ): Promise<OnrampTransaction | null> {
    for (let read = 1; read <= USED_QUOTE_READS; read++) {
      const row = await this.prisma.onrampTransaction.findUnique({
        where: { rampQuoteId: quoteId },
      });
      if (row) return row;
      if (read < USED_QUOTE_READS) {
        await new Promise((resolve) => setTimeout(resolve, USED_QUOTE_WAIT_MS));
      }
    }
    return null;
  }

  /**
   * Dois toques no "confirmar" chegam juntos: o segundo bate na cotação já
   * usada e devolve o que o primeiro criou, em vez de estourar erro.
   */
  private async createOnce<T>(
    find: () => Promise<T | null>,
    create: () => Promise<T>,
  ): Promise<T> {
    try {
      return await create();
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const existing = await find();
        if (existing) return existing;
      }
      throw err;
    }
  }

  private async call<T>(
    provider: RampProviderAdapter,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw provider.translateError(err);
    }
  }

  // ─── Respostas ────────────────────────────────────────────────────────────

  private toQuoteResponse(
    quote: RampQuote,
    rail: RampRail,
    route: RampRouteConfig,
  ): RampQuoteResponse {
    const deposit = quote.direction === RampDirection.DEPOSIT;
    // Aproximados pelo câmbio desta cotação. A taxa do provedor sai em
    // dólar depois do câmbio: no depósito, o limite vale para o que chega
    // líquido, então a pessoa paga a taxa a mais; no saque, ela chega a menos.
    const rate = quote.appliedRate;
    const fee = new Prisma.Decimal(quote.providerFeeUsd).div(100);
    const toFiat = (usd: Prisma.Decimal) =>
      Prisma.Decimal.max(0, deposit ? usd.add(fee) : usd.sub(fee)).mul(rate);
    const step = rail.wholeUnitOnly ? 1 : 0.01;
    const minFiat = roundTo(toFiat(route.minUsd), step, 'up');
    const maxFiat = roundTo(toFiat(route.maxUsd), step, 'down');
    return {
      id: quote.id,
      direction: deposit ? 'deposit' : 'withdrawal',
      country: quote.country,
      provider: quote.provider,
      method: deposit ? rail.payinMethod : rail.payoutMethod,
      fiatCurrency: quote.fiatCurrency,
      wholeUnitOnly: rail.wholeUnitOnly,
      fiatAmount: fromMinor(quote.fiatAmount),
      usdAmount: fromMinor(quote.usdAmount),
      exchangeRate: {
        commercial: quote.commercialRate.toString(),
        applied: quote.appliedRate.toString(),
      },
      fees: {
        providerUsd: fromMinor(quote.providerFeeUsd),
        pigfiUsd: fromMinor(quote.partnerFeeUsd),
      },
      limits: {
        minUsd: route.minUsd.toFixed(2),
        maxUsd: route.maxUsd.toFixed(2),
        minFiat,
        maxFiat,
      },
      expiresAt: quote.expiresAt.toISOString(),
    };
  }

  private toDepositResponse(txn: OnrampTransaction): RampOrderResponse {
    const rail = railForCurrency(txn.fiatCurrency);
    const status = toNeutralStatus(txn.status);
    return {
      id: txn.id,
      direction: 'deposit',
      status,
      country: rail?.country ?? null,
      method: rail?.payinMethod ?? null,
      fiatCurrency: txn.fiatCurrency,
      fiatAmount: fromMinor(txn.amountBrl),
      usdAmount: txn.amountUsdc ? fromMinor(txn.amountUsdc) : null,
      paymentInstructions:
        status === 'awaiting_payment'
          ? ((txn.paymentInstructions as PaymentInstructions | null) ?? null)
          : null,
      signing: null,
      estimatedArrival: null,
      failure: failureOf(txn),
      createdAt: txn.createdAt.toISOString(),
      completedAt: txn.completedAt?.toISOString() ?? null,
    };
  }

  private toWithdrawalResponse(
    txn: OfframpTransaction,
    trustlineXdr: string | null = null,
    estimatedArrival: string | null = null,
  ): RampOrderResponse {
    const rail = railForCurrency(txn.fiatCurrency);
    // Envio feito e ainda sem confirmação da rede: para a pessoa, já saiu.
    const status = isSending(txn) ? 'processing' : toNeutralStatus(txn.status);
    return {
      id: txn.id,
      direction: 'withdrawal',
      status,
      country: rail?.country ?? null,
      method: rail?.payoutMethod ?? null,
      fiatCurrency: txn.fiatCurrency,
      fiatAmount: txn.amountBrl ? fromMinor(txn.amountBrl) : null,
      usdAmount: txn.amountUsdc.div(1_000_000).toFixed(2),
      paymentInstructions: null,
      signing:
        status === 'awaiting_signature' && txn.unsignedDelegationXdr
          ? { delegationXdr: txn.unsignedDelegationXdr, trustlineXdr }
          : null,
      estimatedArrival,
      failure: failureOf(txn),
      createdAt: txn.createdAt.toISOString(),
      completedAt: txn.completedAt?.toISOString() ?? null,
    };
  }
}

/** "200.50" → 20050. O formato já foi conferido no DTO. */
export function toMinor(value: string): number {
  const [whole, decimals = ''] = value.trim().split('.');
  return Number(whole) * 100 + Number(`${decimals}00`.slice(0, 2));
}

/** Zero não vai ao provedor: voltaria com o campo e o texto dele. */
function zeroAmount(field: string) {
  return railError('AMOUNT_REQUIRED', 'Informe um valor maior que zero.', {
    [field]: 'Informe um valor maior que zero.',
  });
}

function fromMinor(value: Prisma.Decimal | number): string {
  return new Prisma.Decimal(value).div(100).toFixed(2);
}

function roundTo(
  value: Prisma.Decimal,
  step: number,
  direction: 'up' | 'down',
): string {
  const units = value.div(step);
  const rounded = direction === 'up' ? units.ceil() : units.floor();
  return rounded.mul(step).toFixed(2);
}

function railForCurrency(currency: string): RampRail | null {
  for (const country of ['BR', 'MX', 'AR', 'CO'] as const) {
    const rail = getRampRail(country);
    if (rail.currency === currency) return rail;
  }
  return null;
}

/**
 * A Etherfuse confere de onde sai o SPEI: a CLABE registrada. O app mostra
 * o final dela, para a pessoa pagar da conta certa.
 */
function withSourceClabe(
  instructions: PaymentInstructions | null,
  account: Pick<EtherfuseAccount, 'bankClabe'> | null,
): PaymentInstructions | null {
  if (!instructions || instructions.method !== 'spei' || !account?.bankClabe) {
    return instructions;
  }
  return { ...instructions, sourceClabeEnding: account.bankClabe.slice(-4) };
}

/** O saque pela Etherfuse vai para a CLABE registrada no cadastro dela. */
function assertSameClabe(
  bankAccount: BlindPayBankAccount,
  account: ReadyEtherfuseAccount,
): void {
  const details = (bankAccount.details ?? {}) as Record<string, unknown>;
  if (details.spei_clabe !== account.bankClabe) {
    throw new ConflictException({
      statusCode: 409,
      code: 'RAMP_BANK_ACCOUNT_MISSING',
      message: 'A conta para o saque não foi encontrada.',
    });
  }
}

/** Motivo da falha ou do estorno, gravado na mudança de estado. */
function failureOf(txn: {
  status: RampStatus;
  failureCode: string | null;
}): { code: string } | null {
  return isFailedRampStatus(txn.status)
    ? { code: txn.failureCode ?? 'PROVIDER_FAILED' }
    : null;
}

function renamePayerFields(err: unknown): unknown {
  if (!(err instanceof HttpException)) return err;
  const body = err.getResponse() as { fields?: Record<string, string> };
  if (!body || typeof body !== 'object' || !body.fields) return err;
  const fields = Object.fromEntries(
    Object.entries(body.fields).map(([key, message]) => [
      PAYER_FIELD_NAMES[key] ?? key,
      message,
    ]),
  );
  return new BadRequestException({ ...body, fields });
}

/** Operação que ainda não chegou ao provedor: não há o que conferir. */
function notAtProvider(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: 'RAMP_NOT_AT_PROVIDER',
    message:
      'A operação ainda não chegou ao provedor (ex.: saque sem assinatura).',
  });
}

function isQuoteUsed(err: unknown): boolean {
  if (!(err instanceof ConflictException)) return false;
  const body = err.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: unknown }).code === RAMP_QUOTE_USED
  );
}

/**
 * Saque com o envio marcado e ainda sem confirmação: o hash da transação (ou,
 * na BlindPay, a assinada) gravado antes de transmitir, e o estado ainda o de
 * espera da assinatura.
 */
export function isSending(txn: OfframpTransaction): boolean {
  return (
    txn.status === RampStatus.DELEGATION_NEEDED &&
    Boolean(txn.signedDelegationHash)
  );
}
