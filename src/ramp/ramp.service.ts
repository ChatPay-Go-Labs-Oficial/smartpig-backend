import {
  explicitOwnDeclaration,
  walletComplianceView,
  completeWalletDeclaration,
  declarationRequired,
  requiresWalletDeclaration,
} from '../blindpay/wallet-compliance';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../infra/prisma/prisma.service';
import { BlindPayService } from '../blindpay/blindpay.service';
import {
  BlindPayUpstreamError,
  type BlindPayErrorBody,
} from '../blindpay/blindpay.errors';
import { StellarService } from '../wallets/stellar.service';
import {
  CreateBankAccountDto,
  CreateBlockchainWalletDto,
  CreateOfframpDto,
  CreateOnrampDto,
  CreateReceiverDto,
  InitiateTosDto,
  OfframpQuoteDto,
  OnrampQuoteDto,
  SubmitOfframpDto,
} from './dto/ramp.dto';
import {
  Prisma,
  RampDirection,
  RampEventSource,
  RampStatus,
} from '@prisma/client';
import {
  RampCapabilitiesService,
  assertRouteLimits,
} from './ramp-capabilities.service';
import { legacyReceiverWhere, receiverWhere } from './kyc-receiver';
import { BlindPayRampProvider } from './providers/blindpay-ramp.provider';
import {
  depositFailureCode,
  isFinalRampStatus,
  mapPayinStatus,
  mapPayoutStatus,
  toLegacyRampStatus,
  withdrawalFailureCode,
} from './ramp-status';
import {
  OFFRAMP_USDC_SCALE,
  ONRAMP_USDC_SCALE,
  RampTransitionsService,
} from './ramp-transitions.service';
import {
  assertEnhancedFields,
  assertIdDocAllowed,
  buildBankAccountParams,
  buildReceiverParams,
  extractPaymentInstructions,
  findRailForRowCurrency,
  getRampRail,
  railForBankAccountType,
  resolveKycType,
  rowCurrency,
  type PaymentInstructions,
} from './ramp-rail-validation';

/**
 * As rotas de hoje só atendem a BlindPay: um depósito ou saque de outro
 * provedor não é achado por elas.
 */
const LEGACY_PROVIDER = 'blindpay';

@Injectable()
export class RampService {
  private readonly logger = new Logger(RampService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly blindpay: BlindPayService,
    private readonly stellarService: StellarService,
    private readonly capabilities: RampCapabilitiesService,
    private readonly provider: BlindPayRampProvider,
    private readonly transitions: RampTransitionsService,
  ) {}

  // ─── Receiver ──────────────────────────────────────────────────────────────

  async createReceiver(dto: CreateReceiverDto) {
    // Toda regra de país roda antes de qualquer chamada à BlindPay: um customer
    // criado lá não pode ser corrigido depois, só substituído.
    const rail = getRampRail(dto.country);
    const kycType = resolveKycType(rail, dto);
    assertEnhancedFields(dto, kycType);
    assertIdDocAllowed(rail, dto);

    // Um cadastro por país: o de outro país fica como está.
    const existing = await this.prisma.blindPayReceiver.findUnique({
      where: { userId_country: { userId: dto.userId, country: rail.country } },
    });
    if (existing) {
      throw new BadRequestException(
        'User already has a BlindPay receiver in this country',
      );
    }

    const bpReceiver = await this.blindpay.createReceiver(
      buildReceiverParams(dto, rail, kycType),
    );

    const name =
      [dto.firstName, dto.lastName].filter(Boolean).join(' ') || dto.email;
    const profilePatch = await this.buildUserProfilePatch(
      dto.userId,
      name,
      dto.email,
    );

    // O registro em `users` nasce vazio no wallet login (auth.service), então o KYC
    // é a primeira vez que temos nome e e-mail do usuário. Grava os dois na mesma
    // transação do receiver: ou as duas tabelas ficam consistentes, ou nenhuma
    // das duas é escrita.
    return this.prisma.$transaction(async (tx) => {
      const receiver = await tx.blindPayReceiver.create({
        data: {
          userId: dto.userId,
          blindpayReceiverId: bpReceiver.id,
          name,
          taxId: dto.taxId,
          // Guardado para auditoria: cada `tos_id` fica ligado a exatamente um
          // customer, então este registra qual aceitação vale para este.
          tosId: dto.tosId,
          // Fixa o rail do receiver: contas, payins e reenvio de KYC seguem
          // este país.
          country: rail.country,
        },
      });

      if (Object.keys(profilePatch).length > 0) {
        await tx.user.update({ where: { id: dto.userId }, data: profilePatch });
      }

      return receiver;
    });
  }

  /**
   * Monta o patch de perfil (`users.name` / `users.email`) a partir dos dados do
   * KYC. Só preenche campo que ainda está vazio — se o usuário já tem nome ou
   * e-mail (login social, edição manual via PATCH /users/:id), esse valor vale
   * mais que o do KYC e não é sobrescrito.
   */
  private async buildUserProfilePatch(
    userId: string,
    name: string,
    email: string,
  ): Promise<{ name?: string; email?: string }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true },
    });
    if (!user) throw new NotFoundException(`User ${userId} not found`);

    const patch: { name?: string; email?: string } = {};

    if (!user.name?.trim() && name.trim()) {
      patch.name = name.trim();
    }

    if (!user.email?.trim() && email?.trim()) {
      // `users.email` é UNIQUE. Nesse ponto o receiver já foi criado na BlindPay,
      // então deixar um P2002 estourar abortaria o onboarding inteiro por um
      // detalhe de perfil. Se o e-mail já é de outra conta, grava só o nome.
      const taken = await this.prisma.user.findFirst({
        where: { email: email.trim(), NOT: { id: userId } },
        select: { id: true },
      });
      if (taken) {
        this.logger.warn(
          `Email already used by another account — skipping users.email for user ${userId}`,
        );
      } else {
        patch.email = email.trim();
      }
    }

    return patch;
  }

  async uploadKycFile(
    fileBuffer: Buffer,
    originalName: string,
    mimeType: string,
  ): Promise<string> {
    return this.blindpay.uploadFile(
      fileBuffer,
      originalName,
      mimeType,
      'onboarding',
    );
  }

  // ─── Terms of Service ──────────────────────────────────────────────────────

  async initiateTos(dto: InitiateTosDto): Promise<{ tosUrl: string }> {
    // BlindPay requires a UUID v4 as idempotency_key
    const idempotencyKey = randomUUID();
    const tosUrl = await this.blindpay.initiateTos(
      idempotencyKey,
      dto.redirectUrl || undefined,
    );
    return { tosUrl };
  }

  async getReceiver(userId: string, country?: string) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, userId, country),
      include: { bankAccounts: true, blockchainWallets: true },
    });
    if (!receiver)
      throw new NotFoundException('Receiver not found for this user');
    return receiver;
  }

  // ─── Bank Accounts ─────────────────────────────────────────────────────────

  async createBankAccount(dto: CreateBankAccountDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, dto.userId, dto.country),
    });
    if (!receiver)
      throw new NotFoundException('Receiver not found — create it first');

    // O tipo de conta vem do país do receiver, nunca do cliente.
    const rail = getRampRail(receiver.country);
    const built = buildBankAccountParams(rail, dto.name, dto);

    const bpAccount = await this.blindpay.createBankAccount(
      receiver.blindpayReceiverId,
      built.params,
    );

    return this.prisma.blindPayBankAccount.create({
      data: {
        receiverId: receiver.id,
        blindpayBankAccountId: bpAccount.id,
        type: rail.bankAccountType,
        pixKey: built.pixKey,
        // Guardado para recriar a conta no reenvio de KYC. Pix não precisa:
        // a chave já está em pixKey.
        ...(built.details ? { details: built.details } : {}),
        isDefault: false,
      },
    });
  }

  async listBankAccounts(userId: string, country?: string) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, userId, country),
    });
    if (!receiver) throw new NotFoundException('Receiver not found');
    return this.prisma.blindPayBankAccount.findMany({
      where: { receiverId: receiver.id },
    });
  }

  // ─── Blockchain Wallets ────────────────────────────────────────────────────

  async getWalletCompliance(
    userId: string,
    country: string,
    stellarAddress: string,
  ) {
    if (country !== 'BR')
      throw new BadRequestException(
        'Wallet compliance is available for country BR',
      );
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, userId, country),
    });
    if (!receiver) return walletComplianceView();
    const local = await this.prisma.blindPayBlockchainWallet.findFirst({
      where: {
        receiverId: receiver.id,
        address: stellarAddress,
        network: this.provider.network,
      },
    });
    if (!local) return walletComplianceView();
    return walletComplianceView(
      await this.blindpay.findExternalWallet(
        receiver.blindpayReceiverId,
        stellarAddress,
        this.provider.network,
        local.blindpayWalletId,
      ),
    );
  }

  async createBlockchainWallet(dto: CreateBlockchainWalletDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, dto.userId, dto.country),
    });
    if (!receiver)
      throw new NotFoundException('Receiver not found — create it first');

    const declaration = explicitOwnDeclaration(dto);
    if (declaration && receiver.country !== 'BR')
      throw new BadRequestException(
        'Use country BR for Pix wallet declarations',
      );

    // A mesma carteira de novo: o app pede quando não tem a autorização do
    // dólar guardada (outro aparelho, app reinstalado, resposta perdida). Volta
    // a já registrada, sem outra na BlindPay, com a autorização só se ela
    // faltar na rede.
    const existing = await this.prisma.blindPayBlockchainWallet.findFirst({
      where: {
        receiverId: receiver.id,
        address: dto.stellarAddress,
        network: this.provider.network,
      },
    });
    if (existing) {
      if (declaration) {
        const remote = await this.blindpay.findExternalWallet(
          receiver.blindpayReceiverId,
          dto.stellarAddress,
          this.provider.network,
          existing.blindpayWalletId,
        );
        if (!remote) throw declarationRequired();
        // Preserve complete declarations, including declarations made in the dashboard.
        if (!completeWalletDeclaration(remote)) {
          if (remote.owner_type && remote.owner_type !== 'self_custody')
            throw declarationRequired();
          const updated = await this.blindpay.updateBlockchainWalletDeclaration(
            receiver.blindpayReceiverId,
            remote.id,
            declaration,
          );
          if (
            !completeWalletDeclaration(updated) ||
            (updated.customer_id ?? updated.receiver_id) !==
              receiver.blindpayReceiverId ||
            updated.address !== dto.stellarAddress ||
            updated.network !== this.provider.network ||
            updated.id !== existing.blindpayWalletId
          )
            throw declarationRequired();
        }
      }
      const trustlineXdr = await this.provider.trustlineXdrIfMissing(
        dto.stellarAddress,
      );
      return { ...existing, trustlineXdr };
    }

    // Recover a provider wallet if the previous create succeeded without a local record.
    const remoteWallet = declaration
      ? await this.blindpay.findExternalWallet(
          receiver.blindpayReceiverId,
          dto.stellarAddress,
          this.provider.network,
        )
      : undefined;
    if (
      declaration &&
      remoteWallet &&
      !completeWalletDeclaration(remoteWallet)
    ) {
      if (remoteWallet.owner_type && remoteWallet.owner_type !== 'self_custody')
        throw declarationRequired();
      const updated = await this.blindpay.updateBlockchainWalletDeclaration(
        receiver.blindpayReceiverId,
        remoteWallet.id,
        declaration,
      );
      if (
        !completeWalletDeclaration(updated) ||
        (updated.customer_id ?? updated.receiver_id) !==
          receiver.blindpayReceiverId ||
        updated.address !== dto.stellarAddress ||
        updated.network !== this.provider.network ||
        updated.id !== remoteWallet.id
      )
        throw declarationRequired();
    }
    const bpWallet =
      remoteWallet ??
      (await this.blindpay.createBlockchainWallet(receiver.blindpayReceiverId, {
        name: dto.name ?? `Stellar wallet for ${receiver.name}`,
        network: this.provider.network,
        address: dto.stellarAddress,
        ...declaration,
      }));

    if (
      declaration &&
      !remoteWallet &&
      (!completeWalletDeclaration(bpWallet) ||
        (bpWallet.customer_id ?? bpWallet.receiver_id) !==
          receiver.blindpayReceiverId ||
        bpWallet.address !== dto.stellarAddress ||
        bpWallet.network !== this.provider.network)
    ) {
      throw declarationRequired();
    }

    // `users.isOnboarded` NÃO é escrito aqui. Registrar a wallet é o último
    // passo que o usuário controla, mas o KYC ainda pode ser rejeitado depois —
    // a flag agora é ligada em RampKycService quando o status vira APPROVED.
    const wallet = await this.prisma.blindPayBlockchainWallet.create({
      data: {
        receiverId: receiver.id,
        blindpayWalletId: bpWallet.id,
        network: this.provider.network,
        address: dto.stellarAddress,
      },
    });

    // Request trustline XDR so the client can sign and submit it to Stellar.
    // The wallet must have a USDB trustline before it can receive on-ramp funds.
    const trustlineXdr = await this.blindpay.createAssetTrustline(
      dto.stellarAddress,
    );

    return { ...wallet, trustlineXdr };
  }

  // ─── On-ramp: Quote ────────────────────────────────────────────────────────

  async getOnrampQuote(dto: OnrampQuoteDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await legacyReceiverWhere(this.prisma, dto.userId),
      select: { id: true, country: true, blindpayReceiverId: true },
    });
    if (!receiver) throw new NotFoundException('Receiver not found');
    const route = await this.capabilities.assertAvailable(
      dto.userId,
      receiver.country,
      RampDirection.DEPOSIT,
    );

    // Escopado pelo receiver: atribuicao de KYC e destino do cripto tem que
    // sair da mesma conta.
    const wallet = await this.prisma.blindPayBlockchainWallet.findFirst({
      where: { id: dto.blockchainWalletId, receiverId: receiver.id },
    });
    if (!wallet) throw new NotFoundException('Blockchain wallet not found');
    if (requiresWalletDeclaration(getRampRail(receiver.country).country))
      await this.blindpay.assertWalletDeclaration(
        receiver.blindpayReceiverId,
        wallet.address,
        this.provider.network,
        wallet.blindpayWalletId,
      );

    const quote = await this.provider.payinQuoteForDto(
      getRampRail(receiver.country),
      dto,
      wallet.blindpayWalletId,
    );
    assertRouteLimits(route, quote.receiver_amount);
    return quote;
  }

  // ─── On-ramp: Create ───────────────────────────────────────────────────────

  async createOnramp(dto: CreateOnrampDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await legacyReceiverWhere(this.prisma, dto.userId),
    });
    if (!receiver) throw new NotFoundException('Receiver not found');
    const route = await this.capabilities.assertAvailable(
      dto.userId,
      receiver.country,
      RampDirection.DEPOSIT,
    );

    const wallet = await this.prisma.blindPayBlockchainWallet.findFirst({
      where: { id: dto.blockchainWalletId, receiverId: receiver.id },
    });
    if (!wallet) throw new NotFoundException('Blockchain wallet not found');
    if (requiresWalletDeclaration(getRampRail(receiver.country).country))
      await this.blindpay.assertWalletDeclaration(
        receiver.blindpayReceiverId,
        wallet.address,
        this.provider.network,
        wallet.blindpayWalletId,
      );

    const rail = getRampRail(receiver.country);

    // Create quote
    const quote = await this.provider.payinQuoteForDto(
      rail,
      dto,
      wallet.blindpayWalletId,
    );
    assertRouteLimits(route, quote.receiver_amount);

    // Create payin
    const payin = await this.blindpay.createPayinStellar({
      payin_quote_id: quote.id,
    });

    // A instrução pode ainda não ter vindo na criação; o sync preenche depois.
    const paymentInstructions = extractPaymentInstructions(
      rail.payinMethod,
      payin,
    );
    if (!paymentInstructions) {
      this.logger.warn(
        `Payin ${payin.id} sem instrução de pagamento (${rail.payinMethod}) na criação`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const row = await tx.onrampTransaction.create({
        data: {
          idempotencyKey: `onramp-${dto.userId}-${Date.now()}`,
          userId: dto.userId,
          receiverId: receiver.id,
          blockchainWalletId: wallet.id,
          blindpayPayinId: payin.id,
          blindpayQuoteId: quote.id,
          fiatCurrency: rail.currency,
          // quote.sender_amount (não o valor do DTO) porque ele fica undefined
          // no fluxo de amountUsd — e mesmo no fluxo fiat é o valor que a
          // BlindPay efetivamente cobrou, não o que o cliente mandou. Unidades
          // menores de fiatCurrency, apesar do nome.
          amountBrl: quote.sender_amount,
          amountUsdc: quote.receiver_amount,
          // pixCode segue existindo para o app atual; fora do Pix fica null.
          pixCode: rail.payinMethod === 'pix' ? payin.pix_code : null,
          paymentInstructions: paymentInstructions ?? Prisma.DbNull,
          status: RampStatus.AWAITING_PAYMENT,
        },
      });
      await this.transitions.recordCreated(tx, 'onramp', row);
      return row;
    });
  }

  /**
   * Client-facing ramp history (Pix/SPEI/Transfers/PSE). Keep the projection
   * explicit: QR codes, payment instructions, XDRs, bank-account references
   * and provider identifiers must never reach the general transaction history
   * endpoint.
   *
   * `amountFiat` vem na moeda de `fiatCurrency`; `amountBrl` continua para o
   * app atual e só é preenchido quando a moeda é BRL.
   */
  async listTransactions(userId: string) {
    const [onramps, offramps] = await Promise.all([
      this.prisma.onrampTransaction.findMany({
        where: { userId },
        select: {
          id: true,
          fiatCurrency: true,
          amountBrl: true,
          amountUsdc: true,
          status: true,
          completedAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.offrampTransaction.findMany({
        where: { userId },
        select: {
          id: true,
          fiatCurrency: true,
          amountBrl: true,
          amountUsdc: true,
          status: true,
          completedAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Valor salvo em unidades menores da moeda; null segue null.
    const fiat = (
      row: { fiatCurrency?: string | null },
      amount: Prisma.Decimal | null | undefined,
    ) => {
      const fiatCurrency = rowCurrency(row);
      const amountFiat = amount?.div(100).toFixed(2) ?? null;
      return {
        fiatCurrency,
        amountFiat,
        amountBrl: fiatCurrency === 'BRL' ? amountFiat : null,
      };
    };

    return [
      ...onramps.map((transaction) => ({
        id: transaction.id,
        direction: 'ONRAMP' as const,
        ...fiat(transaction, transaction.amountBrl),
        amountUsdc:
          transaction.amountUsdc?.div(ONRAMP_USDC_SCALE).toFixed(2) ?? null,
        status: toLegacyRampStatus(transaction.status),
        completedAt: transaction.completedAt,
        createdAt: transaction.createdAt,
      })),
      ...offramps.map((transaction) => ({
        id: transaction.id,
        direction: 'OFFRAMP' as const,
        ...fiat(transaction, transaction.amountBrl),
        amountUsdc: transaction.amountUsdc.div(OFFRAMP_USDC_SCALE).toFixed(6),
        status: toLegacyRampStatus(transaction.status),
        completedAt: transaction.completedAt,
        createdAt: transaction.createdAt,
      })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async getOnramp(id: string, userId: string) {
    const txn = await this.prisma.onrampTransaction.findFirst({
      where: { id, userId, provider: LEGACY_PROVIDER },
    });
    if (!txn) throw new NotFoundException('On-ramp transaction not found');
    return txn;
  }

  /**
   * Fetches the latest payin status directly from BlindPay and updates the
   * local database. Useful when webhooks are not configured or in development.
   */
  async syncOnrampFromBlindPay(id: string, userId: string) {
    const txn = await this.prisma.onrampTransaction.findFirst({
      where: { id, userId, provider: LEGACY_PROVIDER },
    });
    if (!txn) throw new NotFoundException('On-ramp transaction not found');
    if (!txn.blindpayPayinId) {
      throw new BadRequestException('Transaction has no BlindPay payin ID');
    }

    const payin = await this.blindpay.getPayin(txn.blindpayPayinId);
    const status = mapPayinStatus(payin.status, payin.tracking_payment?.step);

    // SPEI/Transfers/PSE podem devolver a instrução só depois da criação.
    // Sem utilidade depois que o payin fechou, então só preenche enquanto
    // ainda dá para pagar.
    const rail = findRailForRowCurrency(txn);
    if (txn.paymentInstructions == null && rail && !isFinalRampStatus(status)) {
      const instructions = extractPaymentInstructions(rail.payinMethod, payin);
      if (instructions) {
        await this.prisma.onrampTransaction.update({
          where: { id: txn.id },
          data: { paymentInstructions: instructions },
        });
      }
    }

    await this.transitions.deposit(txn, {
      status,
      source: RampEventSource.SYNC,
      failureCode: depositFailureCode(payin.tracking_payment?.step),
    });

    return this.prisma.onrampTransaction.findUnique({ where: { id: txn.id } });
  }

  // ─── Off-ramp: Quote ───────────────────────────────────────────────────────

  async getOfframpQuote(dto: OfframpQuoteDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await legacyReceiverWhere(this.prisma, dto.userId),
      select: { id: true },
    });
    if (!receiver) throw new NotFoundException('Receiver not found');

    // Escopado pelo receiver: a conta de destino do saque tem que pertencer a
    // quem esta pedindo a cotacao.
    const bankAccount = await this.prisma.blindPayBankAccount.findFirst({
      where: { id: dto.bankAccountId, receiverId: receiver.id },
    });
    if (!bankAccount) throw new NotFoundException('Bank account not found');
    const route = await this.capabilities.assertAvailable(
      dto.userId,
      railForBankAccountType(bankAccount.type).country,
      RampDirection.WITHDRAW,
    );
    const usdCents = this.provider.microUsdcToCents(dto.amountUsdc);
    assertRouteLimits(route, usdCents);

    return this.provider.payoutQuote(
      bankAccount.blindpayBankAccountId,
      usdCents,
      dto.coverFees ?? false,
    );
  }

  // ─── Off-ramp: Create ──────────────────────────────────────────────────────

  async createOfframp(dto: CreateOfframpDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await legacyReceiverWhere(this.prisma, dto.userId),
    });
    if (!receiver) throw new NotFoundException('Receiver not found');

    const bankAccount = await this.prisma.blindPayBankAccount.findFirst({
      where: { id: dto.bankAccountId, receiverId: receiver.id },
    });
    if (!bankAccount) throw new NotFoundException('Bank account not found');

    // A moeda do payout é a da conta de destino (a BlindPay infere pela conta).
    const payoutRail = railForBankAccountType(bankAccount.type);
    const route = await this.capabilities.assertAvailable(
      dto.userId,
      payoutRail.country,
      RampDirection.WITHDRAW,
    );
    const fiatCurrency = payoutRail.currency;
    const usdCents = this.provider.microUsdcToCents(dto.amountUsdc);
    assertRouteLimits(route, usdCents);

    // Create quote
    const quote = await this.provider.payoutQuote(
      bankAccount.blindpayBankAccountId,
      usdCents,
      dto.coverFees ?? false,
    );

    if (requiresWalletDeclaration(payoutRail.country))
      await this.blindpay.assertWalletDeclaration(
        receiver.blindpayReceiverId,
        dto.senderWalletAddress,
        this.provider.network,
      );

    // Ensure the sender wallet has a USDB trustline before delegation.
    // Returns an unsigned XDR if the trustline is missing; null if already set up.
    const trustlineXdr = await this.provider.trustlineXdrIfMissing(
      dto.senderWalletAddress,
    );

    // Prepare Stellar delegation (returns unsigned XDR for the user to sign)
    const delegation = await this.blindpay.prepareStellarDelegation(
      quote.id,
      dto.senderWalletAddress,
    );

    const txn = await this.prisma.$transaction(async (tx) => {
      const row = await tx.offrampTransaction.create({
        data: {
          idempotencyKey: `offramp-${dto.userId}-${Date.now()}`,
          userId: dto.userId,
          receiverId: receiver.id,
          bankAccountId: bankAccount.id,
          blindpayQuoteId: quote.id,
          amountUsdc: dto.amountUsdc,
          fiatCurrency,
          // Unidades menores de fiatCurrency, apesar do nome.
          amountBrl: quote.receiver_amount,
          senderWalletAddress: dto.senderWalletAddress,
          unsignedDelegationXdr: delegation.transaction_hash,
          status: RampStatus.DELEGATION_NEEDED,
        },
      });
      await this.transitions.recordCreated(tx, 'offramp', row);
      return row;
    });

    return {
      id: txn.id,
      status: txn.status,
      amountUsdc: txn.amountUsdc,
      amountBrl: txn.amountBrl,
      fiatCurrency,
      amountFiat: txn.amountBrl,
      unsignedDelegationXdr: txn.unsignedDelegationXdr,
      // Present only when the sender wallet still needs a USDB trustline.
      // Mobile must sign + submit this XDR before signing the delegation XDR.
      trustlineXdr: trustlineXdr ?? undefined,
    };
  }

  // ─── Off-ramp: Refresh delegation XDR ──────────────────────────────────────

  async refreshOfframpDelegation(id: string, userId: string) {
    const txn = await this.prisma.offrampTransaction.findFirst({
      where: { id, userId, provider: LEGACY_PROVIDER },
    });
    if (!txn) throw new NotFoundException('Off-ramp transaction not found');
    if (txn.status !== RampStatus.DELEGATION_NEEDED) {
      throw new BadRequestException(
        `Cannot refresh delegation in status ${txn.status}`,
      );
    }
    if (txn.signedDelegationHash) {
      throw new BadRequestException('Off-ramp submission in progress');
    }

    const bankAccount = await this.prisma.blindPayBankAccount.findUnique({
      where: { id: txn.bankAccountId },
    });
    if (!bankAccount) throw new NotFoundException('Bank account not found');

    if (
      requiresWalletDeclaration(
        railForBankAccountType(bankAccount.type).country,
      )
    ) {
      await this.assertStoredPixWithdrawalWallet(
        txn.receiverId,
        txn.senderWalletAddress,
      );
    }

    // Create a fresh quote (the previous one may have expired)
    const quote = await this.provider.payoutQuote(
      bankAccount.blindpayBankAccountId,
      this.provider.microUsdcToCents(Number(txn.amountUsdc)),
    );

    // Create a fresh Stellar delegation with the new quote
    const delegation = await this.blindpay.prepareStellarDelegation(
      quote.id,
      txn.senderWalletAddress,
    );

    // Com um envio marcado, a cotação anterior pode ter sido paga: fica.
    const refreshed = await this.prisma.offrampTransaction.updateMany({
      where: {
        id,
        status: RampStatus.DELEGATION_NEEDED,
        signedDelegationHash: null,
      },
      data: {
        blindpayQuoteId: quote.id,
        unsignedDelegationXdr: delegation.transaction_hash,
        amountBrl: quote.receiver_amount,
      },
    });
    if (refreshed.count === 0) {
      throw new BadRequestException('Off-ramp submission in progress');
    }

    return {
      id: txn.id,
      status: txn.status,
      amountUsdc: Number(txn.amountUsdc),
      amountBrl: Number(quote.receiver_amount),
      fiatCurrency: rowCurrency(txn),
      amountFiat: Number(quote.receiver_amount),
      unsignedDelegationXdr: delegation.transaction_hash,
    };
  }

  // ─── Off-ramp: Submit signed delegation ────────────────────────────────────

  async submitOfframp(id: string, userId: string, dto: SubmitOfframpDto) {
    const txn = await this.prisma.offrampTransaction.findFirst({
      where: { id, userId, provider: LEGACY_PROVIDER },
    });
    if (!txn) throw new NotFoundException('Off-ramp transaction not found');
    if (txn.status !== RampStatus.DELEGATION_NEEDED) {
      throw new BadRequestException(
        `Cannot submit delegation in status ${txn.status}`,
      );
    }
    if (!txn.blindpayQuoteId) {
      throw new BadRequestException('Missing BlindPay quote ID on transaction');
    }
    if (!txn.unsignedDelegationXdr) {
      throw new BadRequestException(
        'Missing unsigned delegation XDR on transaction',
      );
    }

    if (
      !txn.signedDelegationHash &&
      requiresWalletDeclaration(findRailForRowCurrency(txn)?.country ?? '')
    ) {
      await this.assertStoredPixWithdrawalWallet(
        txn.receiverId,
        txn.senderWalletAddress,
      );
    }

    // User wallets are sponsored-reserve-only (0 spendable XLM) and can't pay
    // the Stellar network fee themselves. Wrap the user-signed delegation in
    // a Treasury-paid FeeBump before handing it to BlindPay — same pattern
    // used for wallet activation. expectedUnsignedXdr pins the sponsorship to
    // the exact delegation BlindPay generated for this off-ramp, so Treasury
    // never fee-bumps an arbitrary client-supplied transaction.
    const feeBumpXdr = this.stellarService.buildSponsoredFeeBumpXdr(
      dto.signedDelegationHash,
      txn.unsignedDelegationXdr,
    );

    // A BlindPay transmite a transação. A assinada fica gravada antes, como
    // marca do envio: sem resposta dela, o saque espera a conferência na rede
    // (pelo hash da transação) e o aviso dela, que acha o saque pela cotação.
    const claimed = await this.prisma.offrampTransaction.updateMany({
      where: {
        id,
        status: RampStatus.DELEGATION_NEEDED,
        signedDelegationHash: null,
        blindpayQuoteId: txn.blindpayQuoteId,
      },
      data: { signedDelegationHash: dto.signedDelegationHash },
    });
    if (claimed.count === 0) {
      throw new BadRequestException('Off-ramp submission in progress');
    }
    const sending = { ...txn, signedDelegationHash: dto.signedDelegationHash };

    let payout: { id: string };
    try {
      payout = await this.blindpay.createPayoutStellar({
        quote_id: txn.blindpayQuoteId,
        sender_wallet_address: txn.senderWalletAddress,
        signed_transaction: feeBumpXdr,
      });
    } catch (err) {
      if (!isUncertainBlindPayError(err)) {
        // Recusado: nada saiu, e a pessoa pode tentar de novo.
        await this.prisma.offrampTransaction.updateMany({
          where: {
            id,
            status: RampStatus.DELEGATION_NEEDED,
            signedDelegationHash: dto.signedDelegationHash,
          },
          data: { signedDelegationHash: null },
        });
      } else {
        this.logger.warn(
          `Saque ${id}: a BlindPay não respondeu ao envio; a conciliação confere`,
        );
      }
      throw err;
    }

    return this.transitions.withdrawal(
      sending,
      { status: RampStatus.PROCESSING, source: RampEventSource.APP },
      { blindpayPayoutId: payout.id },
    );
  }

  private async assertStoredPixWithdrawalWallet(
    receiverId: string,
    address: string,
  ) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { id: receiverId },
    });
    if (!receiver) throw declarationRequired();
    await this.blindpay.assertWalletDeclaration(
      receiver.blindpayReceiverId,
      address,
      this.provider.network,
    );
  }

  async getOfframp(id: string, userId: string) {
    const txn = await this.prisma.offrampTransaction.findFirst({
      where: { id, userId, provider: LEGACY_PROVIDER },
    });
    if (!txn) throw new NotFoundException('Off-ramp transaction not found');
    return txn;
  }

  /**
   * Fetches the latest payout status directly from BlindPay and updates the
   * local database. Useful when webhooks are not configured or in development.
   */
  async syncOfframpFromBlindPay(id: string, userId: string) {
    const txn = await this.prisma.offrampTransaction.findFirst({
      where: { id, userId, provider: LEGACY_PROVIDER },
    });
    if (!txn) throw new NotFoundException('Off-ramp transaction not found');
    if (!txn.blindpayPayoutId) {
      throw new BadRequestException('Transaction has no BlindPay payout ID');
    }

    const payout = await this.blindpay.getPayout(txn.blindpayPayoutId);
    await this.transitions.withdrawal(txn, {
      status: mapPayoutStatus(payout.status),
      source: RampEventSource.SYNC,
      failureCode: withdrawalFailureCode(
        payout.tracking_payment?.provider_status,
      ),
    });

    return this.prisma.offrampTransaction.findUnique({ where: { id: txn.id } });
  }

  // ─── Webhook ───────────────────────────────────────────────────────────────

  async handlePayinWebhook(
    payinId: string,
    bpStatus: string,
    paymentStep?: string | null,
    webhookEventId?: string | null,
  ) {
    const txn = await this.prisma.onrampTransaction.findUnique({
      where: { blindpayPayinId: payinId },
    });
    if (!txn) {
      this.logger.warn(`Webhook: onramp txn not found for payin ${payinId}`);
      return;
    }

    const status = mapPayinStatus(bpStatus, paymentStep);
    // SPEI/Transfers/PSE podem só devolver a instrução de pagamento depois da
    // criação — o webhook é a primeira chance de gravá-la sem depender de sync.
    const paymentInstructions = await this.webhookPaymentInstructions(
      txn,
      payinId,
      status,
    );

    if (paymentInstructions) {
      await this.prisma.onrampTransaction.update({
        where: { id: txn.id },
        data: { paymentInstructions },
      });
    }
    await this.transitions.deposit(txn, {
      status,
      source: RampEventSource.WEBHOOK,
      failureCode: depositFailureCode(paymentStep),
      webhookEventId,
    });
  }

  /**
   * Instrução de pagamento a gravar via webhook. Só busca o payin na BlindPay
   * quando ela ainda não está gravada e o payin não fechou — depois de final
   * a instrução não tem mais utilidade. Falha na consulta não pode derrubar o
   * update de status.
   */
  private async webhookPaymentInstructions(
    txn: { fiatCurrency?: string | null; paymentInstructions?: unknown },
    payinId: string,
    status: RampStatus,
  ): Promise<PaymentInstructions | null> {
    if (txn.paymentInstructions != null || isFinalRampStatus(status)) {
      return null;
    }
    const rail = findRailForRowCurrency(txn);
    if (!rail) return null;
    try {
      const payin = await this.blindpay.getPayin(payinId);
      return payin ? extractPaymentInstructions(rail.payinMethod, payin) : null;
    } catch (err) {
      this.logger.warn(
        `Webhook: falha ao buscar instruções do payin ${payinId}`,
        err,
      );
      return null;
    }
  }

  async handlePayoutWebhook(
    payoutId: string,
    bpStatus: string,
    details: {
      /** `tracking_payment.provider_status`: `failed` quando o banco recusou. */
      paymentProviderStatus?: string | null;
      webhookEventId?: string | null;
    } = {},
  ) {
    const txn =
      (await this.prisma.offrampTransaction.findUnique({
        where: { blindpayPayoutId: payoutId },
      })) ?? (await this.offrampByPayoutQuote(payoutId));
    if (!txn) {
      this.logger.warn(`Webhook: offramp txn not found for payout ${payoutId}`);
      return;
    }

    const extra = txn.blindpayPayoutId ? {} : { blindpayPayoutId: payoutId };
    const moved = await this.transitions.withdrawal(
      txn,
      {
        status: mapPayoutStatus(bpStatus),
        source: RampEventSource.WEBHOOK,
        failureCode: withdrawalFailureCode(details.paymentProviderStatus),
        webhookEventId: details.webhookEventId,
      },
      extra,
    );
    if (!txn.blindpayPayoutId && !moved.blindpayPayoutId) {
      await this.prisma.offrampTransaction.update({
        where: { id: txn.id },
        data: extra,
      });
    }
  }

  /**
   * Saque criado na BlindPay sem a resposta gravada aqui (ela não respondeu,
   * ou o processo caiu logo depois): a cotação, que vale um saque só, o acha.
   * Sem conseguir ler o saque, o erro sobe: o aviso não fica como processado
   * e a BlindPay entrega de novo.
   */
  private async offrampByPayoutQuote(payoutId: string) {
    const quoteId = (await this.blindpay.getPayout(payoutId)).quote_id;
    if (!quoteId) return null;
    const txn = await this.prisma.offrampTransaction.findFirst({
      where: { blindpayQuoteId: quoteId, blindpayPayoutId: null },
    });
    if (txn) {
      this.logger.warn(
        `Webhook: payout ${payoutId} achado pela cotação no saque ${txn.id}`,
      );
    }
    return txn;
  }
}

/** A BlindPay não respondeu (5xx ou falha de rede): o pedido pode ter entrado. */
function isUncertainBlindPayError(err: unknown): boolean {
  if (!(err instanceof BlindPayUpstreamError)) return true;
  return (
    (err.getResponse() as BlindPayErrorBody).code === 'BLINDPAY_UNAVAILABLE'
  );
}
