import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { EtherfuseApiService } from '../../etherfuse-api/etherfuse-api.service';
import { EtherfuseApiError } from '../../etherfuse-api/etherfuse-api.errors';
import type {
  EtherfuseOrder,
  EtherfuseQuote,
} from '../../etherfuse-api/etherfuse-api.types';
import { StellarService } from '../../wallets/stellar.service';
import type {
  PaymentInstructions,
  ResolvedFiatAmount,
} from '../ramp-rail-validation';
import type { RampRail } from '../ramp-rails';
import { mapEtherfuseOrderStatus } from '../ramp-status';
import type {
  ProviderDepositState,
  ProviderQuote,
  ProviderWithdrawalState,
  RampProviderAdapter,
} from './ramp-provider';

const Decimal = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/** Primeira cotação do depósito em dólar: só para ler o câmbio. */
const PROBE_MXN = '100';
/** As instruções chegam segundos depois da criação do pedido. */
const INSTRUCTION_ATTEMPTS = 8;
const INSTRUCTION_INTERVAL_MS = 750;
/** O dólar digital da Etherfuse: lista de ativos, por uma hora. */
const ASSETS_TTL_MS = 60 * 60_000;

/**
 * A Etherfuse atrás da interface de provedor, no México: depósito
 * por SPEI em pesos e saque para a CLABE. Concentra o que é dela: unidades,
 * câmbio, taxas, estados e erros.
 *
 * O saque segue o padrão do backend: o envio dos dólares digitais é montado
 * aqui, para o endereço e o memo que a Etherfuse dá; a pessoa assina e a
 * tesouraria paga a taxa.
 */
@Injectable()
export class EtherfuseRampProvider implements RampProviderAdapter {
  readonly id = 'etherfuse' as const;
  private readonly logger = new Logger(EtherfuseRampProvider.name);
  private usdcAsset: { at: number; asset: string } | null = null;

  constructor(
    private readonly etherfuse: EtherfuseApiService,
    private readonly stellar: StellarService,
    private readonly config: ConfigService,
  ) {}

  // ─── Depósito ───────────────────────────────────────────────────────────────

  async quoteDeposit(params: {
    rail: RampRail;
    walletRef: string;
    amount: ResolvedFiatAmount;
    bankAccountRef?: string;
    customerRef?: string;
  }): Promise<ProviderQuote> {
    const orgId = required(params.customerRef, 'customerRef');
    const bank = required(params.bankAccountRef, 'bankAccountRef');
    const quote = (sourceAmount: string) =>
      this.depositQuote(orgId, bank, params.walletRef, sourceAmount);

    if (params.amount.kind === 'fiat') {
      return toDepositQuote(await quote(minorToText(params.amount.amount)));
    }

    // Alvo em dólar, já sem as taxas: a Etherfuse só cota pelo que se paga.
    // Lê o câmbio numa cotação de teste e ajusta, como na BlindPay.
    const target = new Decimal(params.amount.amount).div(100);
    let current = await quote(PROBE_MXN);
    let source = wholeUp(target.div(perPeso(current)));
    current = await quote(source.toFixed(0));
    for (
      let attempt = 0;
      attempt < 3 && new Decimal(current.destinationAmount).lessThan(target);
      attempt++
    ) {
      const missing = target.sub(current.destinationAmount);
      source = wholeUp(source.add(missing.div(perPeso(current))));
      current = await quote(source.toFixed(0));
    }
    return toDepositQuote(current);
  }

  async createDeposit(params: {
    rail: RampRail;
    quoteRef: string;
    customerRef?: string;
  }) {
    const orgId = required(params.customerRef, 'customerRef');
    const created = await this.etherfuse.createOrder(orgId, params.quoteRef);
    const order = await this.waitForInstructions(orgId, created, (o) =>
      Boolean(o.fundingInstructions?.destination?.clabe),
    );
    return {
      depositRef: order.id,
      pixCode: null,
      ...depositState(order),
    };
  }

  async getDeposit(params: {
    rail: RampRail;
    depositRef: string;
    customerRef?: string;
  }): Promise<ProviderDepositState> {
    const orgId = required(params.customerRef, 'customerRef');
    return depositState(
      await this.etherfuse.getOrder(orgId, params.depositRef),
    );
  }

  // ─── Saque ──────────────────────────────────────────────────────────────────

  async quoteWithdrawal(params: {
    bankAccountRef: string;
    usdCents: number;
    walletRef?: string;
    customerRef?: string;
  }): Promise<ProviderQuote> {
    const orgId = required(params.customerRef, 'customerRef');
    const quote = await this.etherfuse.createQuote(orgId, {
      source: { type: 'stored', id: required(params.walletRef, 'walletRef') },
      destination: { type: 'stored', id: params.bankAccountRef },
      sourceAmount: minorToText(params.usdCents),
      sourceAsset: await this.usdc(),
      destinationAsset: 'MXN',
      ...this.partnerFee(),
    });
    return toWithdrawalQuote(quote);
  }

  /**
   * Cria o pedido e monta o envio para o endereço e o memo da Etherfuse. A
   * carteira já aceita o dólar digital: não há autorização a pedir.
   */
  async prepareWithdrawal(params: {
    quoteRef: string;
    senderAddress: string;
    customerRef?: string;
  }) {
    const orgId = required(params.customerRef, 'customerRef');
    const created = await this.etherfuse.createOrder(orgId, params.quoteRef);
    const order = await this.waitForInstructions(orgId, created, (o) =>
      Boolean(o.fundingInstructions?.destination?.address),
    );
    const destination = order.fundingInstructions?.destination;
    if (!destination?.address) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'RAMP_PROVIDER_UNAVAILABLE',
        message:
          'O serviço de pagamento não respondeu. Tente de novo em instantes.',
      });
    }
    const prepared = destination.preparedTransaction?.transaction;
    const memo =
      (prepared ? this.stellar.memoOfXdr(prepared) : null) ??
      destination.memo ??
      null;
    const delegationXdr = await this.stellar.buildUsdcPaymentXdr({
      userAddress: params.senderAddress,
      destination: destination.address,
      amount: order.source.amount,
      memo,
    });
    return { delegationXdr, trustlineXdr: null };
  }

  /** Confere a assinada contra a montada e envia, com a taxa da tesouraria. */
  async submitWithdrawal(params: {
    quoteRef: string;
    senderAddress: string;
    signedXdr: string;
    expectedXdr?: string;
  }) {
    const { hash } = await this.stellar.submitFeeBumpTransaction(
      params.signedXdr,
      required(params.expectedXdr, 'expectedXdr'),
    );
    // O pedido nasce com o id da cotação.
    return { withdrawalRef: params.quoteRef, txHash: hash };
  }

  async getWithdrawal(params: {
    withdrawalRef: string;
    customerRef?: string;
  }): Promise<ProviderWithdrawalState> {
    const orgId = required(params.customerRef, 'customerRef');
    const order = await this.etherfuse.getOrder(orgId, params.withdrawalRef);
    const mapped = mapEtherfuseOrderStatus(order.status, 'withdrawal');
    return {
      status: mapped.status,
      estimatedArrival: null,
      failureCode: mapped.failureCode,
    };
  }

  // ─── Erros ──────────────────────────────────────────────────────────────────

  translateError(error: unknown): unknown {
    if (!(error instanceof EtherfuseApiError)) return error;
    if (error.transient) {
      return new ServiceUnavailableException({
        statusCode: 503,
        code: 'RAMP_PROVIDER_UNAVAILABLE',
        message:
          'O serviço de pagamento não respondeu. Tente de novo em instantes.',
      });
    }
    switch (error.slug) {
      case 'amount-out-of-range':
        return error.extra.minimumSourceAmount ||
          /minimum|below/i.test(error.detail)
          ? amountError('RAMP_AMOUNT_BELOW_MIN', 'O valor não cobre o mínimo.')
          : amountError('RAMP_AMOUNT_ABOVE_MAX', 'O valor passa do máximo.');
      case 'order-limit-exceeded':
      case 'volume-limit-exceeded':
      case 'sandbox-limit-exceeded':
        return amountError('RAMP_AMOUNT_ABOVE_MAX', 'O valor passa do máximo.');
      case 'quote-expired':
        return new ConflictException({
          statusCode: 409,
          code: 'RAMP_QUOTE_EXPIRED',
          message: 'A cotação venceu. Faça uma nova.',
        });
      case 'organization-not-approved':
        return new ForbiddenException({
          statusCode: 403,
          code: 'RAMP_KYC_REQUIRED',
          message: 'O cadastro precisa estar aprovado.',
        });
      default:
        return new BadRequestException({
          statusCode: 400,
          code: 'RAMP_PROVIDER_REJECTED',
          message: 'O serviço de pagamento recusou a operação.',
        });
    }
  }

  // ─── Apoio ──────────────────────────────────────────────────────────────────

  private async depositQuote(
    orgId: string,
    bankRef: string,
    walletRef: string,
    sourceAmount: string,
  ): Promise<EtherfuseQuote> {
    return this.etherfuse.createQuote(orgId, {
      source: { type: 'stored', id: bankRef },
      destination: { type: 'stored', id: walletRef },
      sourceAmount,
      sourceAsset: 'MXN',
      destinationAsset: await this.usdc(),
      ...this.partnerFee(),
    });
  }

  /** A taxa do PigFi, quando configurada; sem ela, vale a da conta (zero). */
  private partnerFee(): { partnerFeeBpsOverride?: number } {
    const bps = Number(this.config.get('ETHERFUSE_PARTNER_FEE_BPS') ?? '');
    return Number.isInteger(bps) && bps > 0
      ? { partnerFeeBpsOverride: bps }
      : {};
  }

  /**
   * O dólar digital da Etherfuse na Stellar, da lista dela. Tem de ser o
   * mesmo que as carteiras do PigFi aceitam; outro chegaria como saldo a
   * resgatar.
   */
  private async usdc(): Promise<string> {
    if (this.usdcAsset && Date.now() - this.usdcAsset.at < ASSETS_TTL_MS) {
      return this.usdcAsset.asset;
    }
    const assets = await this.etherfuse.supportedAssets('stellar');
    const found = assets.find((a) => a.symbol === 'USDC');
    const issuer = this.stellar.getUsdcIssuer();
    if (!found || found.asset.split(':')[1] !== issuer) {
      this.logger.error(
        `USDC da Etherfuse (${found?.asset ?? 'ausente'}) diferente do configurado`,
      );
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'RAMP_PROVIDER_UNAVAILABLE',
        message: 'O serviço de pagamento não está disponível.',
      });
    }
    this.usdcAsset = { at: Date.now(), asset: found.asset };
    return found.asset;
  }

  private async waitForInstructions(
    orgId: string,
    order: EtherfuseOrder,
    ready: (order: EtherfuseOrder) => boolean,
  ): Promise<EtherfuseOrder> {
    let current = order;
    for (let i = 0; i < INSTRUCTION_ATTEMPTS && !ready(current); i++) {
      await this.wait(INSTRUCTION_INTERVAL_MS);
      current = await this.etherfuse.getOrder(orgId, order.id);
    }
    return current;
  }

  /** Separado para os testes não esperarem. */
  protected wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// ─── Conversões ─────────────────────────────────────────────────────────────

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Etherfuse: ${name} ausente`);
  return value;
}

/** 20050 → "200.50". */
function minorToText(minor: number): string {
  return new Decimal(minor).div(100).toFixed(2);
}

function wholeUp(value: Decimal): Decimal {
  return value.ceil();
}

/** Dólares por peso, pela própria cotação. */
function perPeso(quote: EtherfuseQuote): Decimal {
  return new Decimal(quote.destinationAmount).div(quote.sourceAmount);
}

/** Câmbio em pesos por dólar, qualquer que seja o sentido do número. */
function pesosPerDollar(rate: string | undefined, fallback: Decimal): number {
  if (!rate) return fallback.toNumber();
  const value = new Decimal(rate);
  if (value.lessThanOrEqualTo(0)) return fallback.toNumber();
  return (value.lessThan(1) ? new Decimal(1).div(value) : value)
    .toDecimalPlaces(6)
    .toNumber();
}

function toUsdCents(
  amount: string,
  asset: string,
  pesosPerUsd: number,
): Decimal {
  const value = new Decimal(amount);
  return (asset === 'MXN' ? value.div(pesosPerUsd) : value).mul(100);
}

function feesInUsdCents(quote: EtherfuseQuote, pesosPerUsd: number) {
  const total = toUsdCents(quote.feeAmount, quote.sourceAsset, pesosPerUsd);
  const partner = quote.fees
    .filter((f) => f.type === 'partnerFee')
    .reduce(
      (sum, f) => sum.add(toUsdCents(f.amount, f.asset, pesosPerUsd)),
      new Decimal(0),
    );
  return {
    providerFeeUsdCents: Decimal.max(0, total.sub(partner))
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toNumber(),
    partnerFeeUsdCents: partner
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toNumber(),
  };
}

/** Depósito: pesos pagos, dólares recebidos (já sem as taxas). */
export function toDepositQuote(quote: EtherfuseQuote): ProviderQuote {
  const pesos = new Decimal(quote.sourceAmount);
  const dollars = new Decimal(quote.destinationAmount);
  const applied = pesos.div(dollars).toDecimalPlaces(6);
  const commercial = pesosPerDollar(
    quote.midMarketRate ?? quote.rateBeforeFees,
    applied,
  );
  return {
    quoteRef: quote.quoteId,
    fiatMinor: pesos
      .mul(100)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toNumber(),
    usdCents: dollars
      .mul(100)
      .toDecimalPlaces(0, Decimal.ROUND_DOWN)
      .toNumber(),
    commercialRate: commercial,
    appliedRate: applied.toNumber(),
    ...feesInUsdCents(quote, commercial),
    expiresAt: new Date(quote.expiresAt),
  };
}

/** Saque: dólares que saem, pesos que chegam (já sem as taxas). */
export function toWithdrawalQuote(quote: EtherfuseQuote): ProviderQuote {
  const dollars = new Decimal(quote.sourceAmount);
  const pesos = new Decimal(quote.destinationAmount);
  const applied = pesos.div(dollars).toDecimalPlaces(6);
  const commercial = pesosPerDollar(
    quote.midMarketRate ?? quote.rateBeforeFees,
    applied,
  );
  return {
    quoteRef: quote.quoteId,
    fiatMinor: pesos.mul(100).toDecimalPlaces(0, Decimal.ROUND_DOWN).toNumber(),
    usdCents: dollars
      .mul(100)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toNumber(),
    commercialRate: commercial,
    appliedRate: applied.toNumber(),
    ...feesInUsdCents(quote, commercial),
    expiresAt: new Date(quote.expiresAt),
  };
}

/** As instruções do SPEI, quando já chegaram. */
export function speiInstructions(
  order: EtherfuseOrder,
): PaymentInstructions | null {
  const instructions = order.fundingInstructions;
  const destination = instructions?.destination;
  if (!instructions || !destination?.clabe) return null;
  return {
    method: 'spei',
    clabe: destination.clabe,
    ...(instructions.reference ? { reference: instructions.reference } : {}),
    ...(destination.bankName ? { bankName: destination.bankName } : {}),
    ...(destination.recipientName
      ? { recipientName: destination.recipientName }
      : {}),
    amount: new Decimal(order.source.amount).toFixed(2),
    deadline: instructions.fundingDeadline,
  };
}

export function depositState(order: EtherfuseOrder): ProviderDepositState {
  const mapped = mapEtherfuseOrderStatus(order.status, 'deposit');
  return {
    status: mapped.status,
    instructions: speiInstructions(order),
    failureCode: mapped.failureCode,
    ...(order.status === 'claimable' ? { awaitingClaim: true } : {}),
  };
}

function amountError(code: string, message: string) {
  return new BadRequestException({ statusCode: 400, code, message });
}
