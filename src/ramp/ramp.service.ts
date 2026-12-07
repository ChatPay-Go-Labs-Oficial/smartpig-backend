import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../infra/prisma/prisma.service';
import { BlindPayService } from '../blindpay/blindpay.service';
import { StellarService } from '../wallets/stellar.service';
import { ConfigService } from '@nestjs/config';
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
import type {
  BlindPayPayinQuote,
  CreatePayinQuoteParams,
} from '../blindpay/dto/blindpay.dto';
import { Prisma, RampDirection, RampStatus } from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { RampCapabilitiesService } from './ramp-capabilities.service';
import { stellarNetwork } from './ramp-network';
import {
  assertEnhancedFields,
  assertIdDocAllowed,
  buildBankAccountParams,
  buildPayerRules,
  buildReceiverParams,
  extractPaymentInstructions,
  findRailForRowCurrency,
  getRampRail,
  railForBankAccountType,
  resolveFiatAmount,
  resolveKycType,
  rowCurrency,
  type FiatAmountInput,
  type PayerRulesInput,
  type PaymentInstructions,
} from './ramp-rail-validation';
import type { RampRail } from './ramp-rails';

/**
 * Unidade do `amountUsdc` gravado em cada direção. O onramp guarda o
 * `receiver_amount` da cotação da BlindPay, em centavos; o offramp guarda o
 * valor do DTO, em micro-USDC. Quem mostra o valor divide por estas escalas.
 */
const ONRAMP_USDC_SCALE = 100;
const OFFRAMP_USDC_SCALE = 1_000_000;

@Injectable()
export class RampService {
  private readonly logger = new Logger(RampService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly blindpay: BlindPayService,
    private readonly stellarService: StellarService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
    private readonly capabilities: RampCapabilitiesService,
  ) {}

  private get network(): 'stellar' | 'stellar_testnet' {
    return stellarNetwork(this.config);
  }

  private get isTestnet(): boolean {
    return this.network === 'stellar_testnet';
  }

  /** USDC on mainnet, USDB on dev/testnet (BlindPay doesn't support USDC in dev) */
  private get rampToken(): 'USDC' | 'USDB' {
    return this.config.get<string>(
      'BLINDPAY_TOKEN',
      this.network === 'stellar' ? 'USDC' : 'USDB',
    ) as 'USDC' | 'USDB';
  }

  /**
   * ID do partner fee configurado no painel da BlindPay — não hardcoded
   * porque difere entre instâncias sandbox/produção. `null` (não passar o
   * campo) faz a BlindPay cair no fee padrão da instância.
   */
  private get partnerFeeId(): string | null {
    return this.config.get<string>('BLINDPAY_PARTNER_FEE_ID') ?? null;
  }

  /**
   * `request_amount` no endpoint de cotação da BlindPay é em centavos
   * ("1000 represents 10.00", por doc oficial da API) — mas todo o resto do
   * sistema (DTOs, banco, app) representa USDC em micro-unidades
   * (1 USDC = 1_000_000). Sem essa conversão na borda da chamada, um saque de
   * $10.55 vira `request_amount: 10_550_000`, que a BlindPay lê como
   * $105,500.00 e rejeita por estourar o limite.
   */
  private microUsdcToCents(amountUsdc: number): number {
    return Math.round(amountUsdc / 10_000);
  }

  /**
   * Payin quote com currency_type: 'receiver' trata request_amount como alvo
   * BRUTO — a BlindPay desconta a taxa (percentual + flat) dele antes de
   * creditar. Testado na sandbox: pedir 1000 (alvo de $10) devolveu
   * receiver_amount 939 ($9.39 líquido). Como a fórmula exata da taxa não é
   * exposta de forma estável pela API (o flat_fee de $0.10 observado não vem
   * do cadastro do partner fee), reconsultamos a BlindPay com o alvo
   * ajustado pelo shortfall em vez de tentar replicar o cálculo dela — mais
   * confiável e sobrevive a mudanças na taxa sem precisar hardcodar nada.
   */
  private async quotePayinForTarget(
    targetReceiverCents: number,
    base: Omit<CreatePayinQuoteParams, 'request_amount' | 'currency_type'>,
  ): Promise<BlindPayPayinQuote> {
    let requestAmount = targetReceiverCents;
    let quote = await this.blindpay.createPayinQuote({
      ...base,
      currency_type: 'receiver',
      request_amount: requestAmount,
    });
    for (
      let attempt = 0;
      attempt < 3 && quote.receiver_amount < targetReceiverCents;
      attempt++
    ) {
      requestAmount += targetReceiverCents - quote.receiver_amount;
      quote = await this.blindpay.createPayinQuote({
        ...base,
        currency_type: 'receiver',
        request_amount: requestAmount,
      });
    }
    return quote;
  }

  /**
   * Onramp aceita valor alvo em duas direções: amountFiat/amountBrl (quanto o
   * usuário paga na moeda do rail) ou amountUsd (quanto ele quer RECEBER
   * líquido em USDC, já compensando a taxa) — os chips de valor rápido do app
   * usam amountUsd porque o mínimo da BlindPay ($10) é em dólar, e o usuário
   * não tem como saber quanto digitar na moeda local pra bater nesse mínimo
   * sem consultar o câmbio primeiro.
   *
   * Método de pagamento e payer_rules vêm do rail do receiver. payer_rules vai
   * em toda tentativa de cotação e nunca é persistido.
   */
  private async createPayinQuoteForDto(
    rail: RampRail,
    dto: FiatAmountInput & PayerRulesInput,
    base: Pick<
      CreatePayinQuoteParams,
      'blockchain_wallet_id' | 'token' | 'partner_fee_id'
    >,
  ): Promise<BlindPayPayinQuote> {
    const amount = resolveFiatAmount(rail, dto);
    const payerRules = buildPayerRules(rail, dto);
    const params = {
      ...base,
      payment_method: rail.payinMethod,
      ...(payerRules ? { payer_rules: payerRules } : {}),
    };
    if (amount.kind === 'usd') {
      return this.quotePayinForTarget(amount.amount, params);
    }
    return this.blindpay.createPayinQuote({
      ...params,
      currency_type: 'sender',
      request_amount: amount.amount,
    });
  }

  // ─── Receiver ──────────────────────────────────────────────────────────────

  async createReceiver(dto: CreateReceiverDto) {
    // Toda regra de país roda antes de qualquer chamada à BlindPay: um customer
    // criado lá não pode ser corrigido depois, só substituído.
    const rail = getRampRail(dto.country);
    const kycType = resolveKycType(rail, dto);
    assertEnhancedFields(dto, kycType);
    assertIdDocAllowed(rail, dto);

    const existing = await this.prisma.blindPayReceiver.findUnique({
      where: { userId: dto.userId },
    });
    if (existing) {
      throw new BadRequestException('User already has a BlindPay receiver');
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

  async getReceiver(userId: string) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId },
      include: { bankAccounts: true, blockchainWallets: true },
    });
    if (!receiver)
      throw new NotFoundException('Receiver not found for this user');
    return receiver;
  }

  // ─── Bank Accounts ─────────────────────────────────────────────────────────

  async createBankAccount(dto: CreateBankAccountDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId: dto.userId },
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

  async listBankAccounts(userId: string) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId },
    });
    if (!receiver) throw new NotFoundException('Receiver not found');
    return this.prisma.blindPayBankAccount.findMany({
      where: { receiverId: receiver.id },
    });
  }

  // ─── Blockchain Wallets ────────────────────────────────────────────────────

  async createBlockchainWallet(dto: CreateBlockchainWalletDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId: dto.userId },
    });
    if (!receiver)
      throw new NotFoundException('Receiver not found — create it first');

    const bpWallet = await this.blindpay.createBlockchainWallet(
      receiver.blindpayReceiverId,
      {
        name: dto.name ?? `Stellar wallet for ${receiver.name}`,
        network: this.network,
        address: dto.stellarAddress,
      },
    );

    // `users.isOnboarded` NÃO é escrito aqui. Registrar a wallet é o último
    // passo que o usuário controla, mas o KYC ainda pode ser rejeitado depois —
    // a flag agora é ligada em RampKycService quando o status vira APPROVED.
    const wallet = await this.prisma.blindPayBlockchainWallet.create({
      data: {
        receiverId: receiver.id,
        blindpayWalletId: bpWallet.id,
        network: this.network,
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
      where: { userId: dto.userId },
      select: { id: true, country: true },
    });
    if (!receiver) throw new NotFoundException('Receiver not found');
    await this.capabilities.assertAvailable(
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

    return this.createPayinQuoteForDto(getRampRail(receiver.country), dto, {
      blockchain_wallet_id: wallet.blindpayWalletId,
      token: this.rampToken,
      partner_fee_id: this.partnerFeeId,
    });
  }

  // ─── On-ramp: Create ───────────────────────────────────────────────────────

  async createOnramp(dto: CreateOnrampDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId: dto.userId },
    });
    if (!receiver) throw new NotFoundException('Receiver not found');
    await this.capabilities.assertAvailable(
      dto.userId,
      receiver.country,
      RampDirection.DEPOSIT,
    );

    const wallet = await this.prisma.blindPayBlockchainWallet.findFirst({
      where: { id: dto.blockchainWalletId, receiverId: receiver.id },
    });
    if (!wallet) throw new NotFoundException('Blockchain wallet not found');

    const rail = getRampRail(receiver.country);

    // Create quote
    const quote = await this.createPayinQuoteForDto(rail, dto, {
      blockchain_wallet_id: wallet.blindpayWalletId,
      token: this.rampToken,
      partner_fee_id: this.partnerFeeId,
    });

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

    // TESTNET ONLY: simulate USDB delivery — BlindPay dev env never auto-completes
    // tracking_complete for Stellar. Remove when going to mainnet.
    if (this.isTestnet) {
      await this.blindpay.mintUsdbStellar(
        wallet.address,
        String(quote.receiver_amount ?? 10),
      );
    }

    return this.prisma.onrampTransaction.create({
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
        status: transaction.status,
        completedAt: transaction.completedAt,
        createdAt: transaction.createdAt,
      })),
      ...offramps.map((transaction) => ({
        id: transaction.id,
        direction: 'OFFRAMP' as const,
        ...fiat(transaction, transaction.amountBrl),
        amountUsdc: transaction.amountUsdc.div(OFFRAMP_USDC_SCALE).toFixed(6),
        status: transaction.status,
        completedAt: transaction.completedAt,
        createdAt: transaction.createdAt,
      })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async getOnramp(id: string, userId: string) {
    const txn = await this.prisma.onrampTransaction.findFirst({
      where: { id, userId },
    });
    if (!txn) throw new NotFoundException('On-ramp transaction not found');
    return txn;
  }

  /**
   * Fetches the latest payin status directly from BlindPay and updates the
   * local database. Useful when webhooks are not configured or in development
   * (mirrors EtherfuseRampService.syncOrderFromEtherfuse).
   */
  async syncOnrampFromBlindPay(id: string, userId: string) {
    const txn = await this.prisma.onrampTransaction.findFirst({
      where: { id, userId },
    });
    if (!txn) throw new NotFoundException('On-ramp transaction not found');
    if (!txn.blindpayPayinId) {
      throw new BadRequestException('Transaction has no BlindPay payin ID');
    }

    const payin = await this.blindpay.getPayin(txn.blindpayPayinId);
    const status = this.mapPayinStatus(payin.status);

    // SPEI/Transfers/PSE podem devolver a instrução só depois da criação.
    // Sem utilidade depois que o payin fechou, então só preenche enquanto
    // ainda dá para pagar.
    const rail = findRailForRowCurrency(txn);
    if (txn.paymentInstructions == null && rail && !this.isFinal(status)) {
      const instructions = extractPaymentInstructions(rail.payinMethod, payin);
      if (instructions) {
        await this.prisma.onrampTransaction.update({
          where: { id: txn.id },
          data: { paymentInstructions: instructions },
        });
      }
    }

    if (status !== txn.status) {
      await this.prisma.onrampTransaction.update({
        where: { id: txn.id },
        data: {
          status,
          completedAt: ['COMPLETED', 'FAILED', 'REFUNDED'].includes(status)
            ? new Date()
            : undefined,
        },
      });
      this.logger.log(`Onramp ${txn.id} synced: ${txn.status} → ${status}`);
      await this.notifyRampTransition('onramp', txn, status);
    }

    return this.prisma.onrampTransaction.findUnique({ where: { id: txn.id } });
  }

  // ─── Off-ramp: Quote ───────────────────────────────────────────────────────

  async getOfframpQuote(dto: OfframpQuoteDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId: dto.userId },
      select: { id: true },
    });
    if (!receiver) throw new NotFoundException('Receiver not found');

    // Escopado pelo receiver: a conta de destino do saque tem que pertencer a
    // quem esta pedindo a cotacao.
    const bankAccount = await this.prisma.blindPayBankAccount.findFirst({
      where: { id: dto.bankAccountId, receiverId: receiver.id },
    });
    if (!bankAccount) throw new NotFoundException('Bank account not found');
    await this.capabilities.assertAvailable(
      dto.userId,
      railForBankAccountType(bankAccount.type).country,
      RampDirection.WITHDRAW,
    );

    return this.blindpay.createPayoutQuote({
      bank_account_id: bankAccount.blindpayBankAccountId,
      currency_type: 'sender',
      network: this.network,
      token: this.rampToken,
      request_amount: this.microUsdcToCents(dto.amountUsdc),
      cover_fees: dto.coverFees ?? false,
      partner_fee_id: this.partnerFeeId,
    });
  }

  // ─── Off-ramp: Create ──────────────────────────────────────────────────────

  async createOfframp(dto: CreateOfframpDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId: dto.userId },
    });
    if (!receiver) throw new NotFoundException('Receiver not found');

    const bankAccount = await this.prisma.blindPayBankAccount.findFirst({
      where: { id: dto.bankAccountId, receiverId: receiver.id },
    });
    if (!bankAccount) throw new NotFoundException('Bank account not found');

    // A moeda do payout é a da conta de destino (a BlindPay infere pela conta).
    const payoutRail = railForBankAccountType(bankAccount.type);
    await this.capabilities.assertAvailable(
      dto.userId,
      payoutRail.country,
      RampDirection.WITHDRAW,
    );
    const fiatCurrency = payoutRail.currency;

    // Create quote
    const quote = await this.blindpay.createPayoutQuote({
      bank_account_id: bankAccount.blindpayBankAccountId,
      currency_type: 'sender',
      network: this.network,
      token: this.rampToken,
      request_amount: this.microUsdcToCents(dto.amountUsdc),
      cover_fees: dto.coverFees ?? false,
      partner_fee_id: this.partnerFeeId,
    });

    // Ensure the sender wallet has a USDB trustline before delegation.
    // Returns an unsigned XDR if the trustline is missing; null if already set up.
    const trustlineXdr = await this.blindpay.createAssetTrustline(
      dto.senderWalletAddress,
    );

    // Prepare Stellar delegation (returns unsigned XDR for the user to sign)
    const delegation = await this.blindpay.prepareStellarDelegation(
      quote.id,
      dto.senderWalletAddress,
    );

    const txn = await this.prisma.offrampTransaction.create({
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
      where: { id, userId },
    });
    if (!txn) throw new NotFoundException('Off-ramp transaction not found');
    if (txn.status !== RampStatus.DELEGATION_NEEDED) {
      throw new BadRequestException(
        `Cannot refresh delegation in status ${txn.status}`,
      );
    }

    const bankAccount = await this.prisma.blindPayBankAccount.findUnique({
      where: { id: txn.bankAccountId },
    });
    if (!bankAccount) throw new NotFoundException('Bank account not found');

    // Create a fresh quote (the previous one may have expired)
    const quote = await this.blindpay.createPayoutQuote({
      bank_account_id: bankAccount.blindpayBankAccountId,
      currency_type: 'sender',
      network: this.network,
      token: this.rampToken,
      request_amount: this.microUsdcToCents(Number(txn.amountUsdc)),
      partner_fee_id: this.partnerFeeId,
    });

    // Create a fresh Stellar delegation with the new quote
    const delegation = await this.blindpay.prepareStellarDelegation(
      quote.id,
      txn.senderWalletAddress,
    );

    await this.prisma.offrampTransaction.update({
      where: { id },
      data: {
        blindpayQuoteId: quote.id,
        unsignedDelegationXdr: delegation.transaction_hash,
        amountBrl: quote.receiver_amount,
      },
    });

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
      where: { id, userId },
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

    // Submit payout to BlindPay with the Treasury-sponsored fee-bump envelope
    const payout = await this.blindpay.createPayoutStellar({
      quote_id: txn.blindpayQuoteId,
      sender_wallet_address: txn.senderWalletAddress,
      signed_transaction: feeBumpXdr,
    });

    return this.prisma.offrampTransaction.update({
      where: { id },
      data: {
        blindpayPayoutId: payout.id,
        signedDelegationHash: dto.signedDelegationHash,
        status: RampStatus.PROCESSING,
      },
    });
  }

  async getOfframp(id: string, userId: string) {
    const txn = await this.prisma.offrampTransaction.findFirst({
      where: { id, userId },
    });
    if (!txn) throw new NotFoundException('Off-ramp transaction not found');
    return txn;
  }

  /**
   * Fetches the latest payout status directly from BlindPay and updates the
   * local database. Useful when webhooks are not configured or in development
   * (mirrors EtherfuseRampService.syncOrderFromEtherfuse).
   */
  async syncOfframpFromBlindPay(id: string, userId: string) {
    const txn = await this.prisma.offrampTransaction.findFirst({
      where: { id, userId },
    });
    if (!txn) throw new NotFoundException('Off-ramp transaction not found');
    if (!txn.blindpayPayoutId) {
      throw new BadRequestException('Transaction has no BlindPay payout ID');
    }

    const payout = await this.blindpay.getPayout(txn.blindpayPayoutId);
    const status = this.mapPayoutStatus(payout.status);

    if (status !== txn.status) {
      await this.prisma.offrampTransaction.update({
        where: { id: txn.id },
        data: {
          status,
          completedAt: ['COMPLETED', 'FAILED'].includes(status)
            ? new Date()
            : undefined,
        },
      });
      this.logger.log(`Offramp ${txn.id} synced: ${txn.status} → ${status}`);
      await this.notifyRampTransition('offramp', txn, status);
    }

    return this.prisma.offrampTransaction.findUnique({ where: { id: txn.id } });
  }

  // ─── Webhook ───────────────────────────────────────────────────────────────

  async handlePayinWebhook(payinId: string, bpStatus: string) {
    const txn = await this.prisma.onrampTransaction.findUnique({
      where: { blindpayPayinId: payinId },
    });
    if (!txn) {
      this.logger.warn(`Webhook: onramp txn not found for payin ${payinId}`);
      return;
    }

    const status = this.mapPayinStatus(bpStatus);
    // SPEI/Transfers/PSE podem só devolver a instrução de pagamento depois da
    // criação — o webhook é a primeira chance de gravá-la sem depender de sync.
    const paymentInstructions = await this.webhookPaymentInstructions(
      txn,
      payinId,
      status,
    );

    await this.prisma.onrampTransaction.update({
      where: { id: txn.id },
      data: {
        status,
        ...(paymentInstructions ? { paymentInstructions } : {}),
        completedAt: ['COMPLETED', 'FAILED', 'REFUNDED'].includes(status)
          ? new Date()
          : undefined,
      },
    });
    this.logger.log(`Onramp ${txn.id} updated to ${status}`);
    await this.notifyRampTransition('onramp', txn, status);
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
    if (txn.paymentInstructions != null || this.isFinal(status)) return null;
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

  async handlePayoutWebhook(payoutId: string, bpStatus: string) {
    const txn = await this.prisma.offrampTransaction.findUnique({
      where: { blindpayPayoutId: payoutId },
    });
    if (!txn) {
      this.logger.warn(`Webhook: offramp txn not found for payout ${payoutId}`);
      return;
    }

    const status = this.mapPayoutStatus(bpStatus);
    await this.prisma.offrampTransaction.update({
      where: { id: txn.id },
      data: {
        status,
        completedAt: ['COMPLETED', 'FAILED'].includes(status)
          ? new Date()
          : undefined,
      },
    });
    this.logger.log(`Offramp ${txn.id} updated to ${status}`);
    await this.notifyRampTransition('offramp', txn, status);
  }

  /**
   * Push de conclusão/falha, só na transição para um status final e sempre
   * depois de o status estar gravado. O webhook e o sync manual podem ver a
   * mesma transição; o dedupeKey garante um único push. REFUNDED conta como
   * falha para o usuário: o dinheiro voltou e o depósito não aconteceu.
   */
  private async notifyRampTransition(
    kind: 'onramp' | 'offramp',
    txn: {
      id: string;
      userId: string;
      status: RampStatus;
      amountUsdc?: Prisma.Decimal | null;
    },
    next: RampStatus,
  ): Promise<void> {
    if (next === txn.status) return;
    const outcome =
      next === RampStatus.COMPLETED
        ? 'COMPLETED'
        : next === RampStatus.FAILED || next === RampStatus.REFUNDED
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

  private isFinal(status: RampStatus): boolean {
    return (
      status === RampStatus.COMPLETED ||
      status === RampStatus.FAILED ||
      status === RampStatus.REFUNDED
    );
  }

  private mapPayinStatus(bpStatus: string): RampStatus {
    switch (bpStatus) {
      case 'completed':
        return RampStatus.COMPLETED;
      case 'failed':
        return RampStatus.FAILED;
      case 'refunded':
        return RampStatus.REFUNDED;
      case 'on_hold':
        return RampStatus.PROCESSING;
      default:
        return RampStatus.PROCESSING;
    }
  }

  private mapPayoutStatus(bpStatus: string): RampStatus {
    switch (bpStatus) {
      case 'completed':
        return RampStatus.COMPLETED;
      case 'failed':
        return RampStatus.FAILED;
      case 'on_hold':
        return RampStatus.PROCESSING;
      default:
        return RampStatus.PROCESSING;
    }
  }
}
