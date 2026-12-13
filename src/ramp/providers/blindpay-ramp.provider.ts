import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BlindPayService } from '../../blindpay/blindpay.service';
import {
  BlindPayUpstreamError,
  type BlindPayErrorBody,
} from '../../blindpay/blindpay.errors';
import type {
  BlindPayPayerRules,
  BlindPayPayin,
  BlindPayPayinQuote,
  BlindPayPayoutQuote,
  CreatePayinQuoteParams,
} from '../../blindpay/dto/blindpay.dto';
import { StellarService } from '../../wallets/stellar.service';
import { stellarNetwork } from '../ramp-network';
import {
  buildPayerRules,
  extractPaymentInstructions,
  resolveFiatAmount,
  type FiatAmountInput,
  type PayerRulesInput,
  type ResolvedFiatAmount,
} from '../ramp-rail-validation';
import type { RampRail } from '../ramp-rails';
import {
  depositFailureCode,
  isFailedRampStatus,
  mapPayinStatus,
  mapPayoutStatus,
  withdrawalFailureCode,
} from '../ramp-status';
import type {
  ProviderDepositState,
  ProviderQuote,
  ProviderWithdrawalState,
  RampProviderAdapter,
} from './ramp-provider';

/** Erros da BlindPay que passam sozinhos: a pessoa tenta de novo. */
const TRANSIENT_MESSAGES = new Set(['trades_book_failed']);
const TRANSIENT_CODES = new Set([
  'BLINDPAY_UNAVAILABLE',
  'BLINDPAY_RATE_LIMITED',
  'BLINDPAY_UNAUTHORIZED',
]);

/**
 * A BlindPay atrás da interface de provedor. Concentra o que é dela: token,
 * rede, taxa de parceiro, unidades das cotações, estados e erros. As rotas de
 * hoje usam os métodos crus (a resposta delas segue no formato da BlindPay);
 * as neutras, os da interface.
 */
/** A cotação já virou um pedido no provedor. */
export const RAMP_QUOTE_USED = 'RAMP_QUOTE_USED';

@Injectable()
export class BlindPayRampProvider implements RampProviderAdapter {
  readonly id = 'blindpay' as const;

  constructor(
    private readonly blindpay: BlindPayService,
    private readonly config: ConfigService,
    private readonly stellar: StellarService,
  ) {}

  get network(): 'stellar' | 'stellar_testnet' {
    return stellarNetwork(this.config);
  }

  /** USDC on mainnet, USDB on dev/testnet (BlindPay doesn't support USDC in dev) */
  get rampToken(): 'USDC' | 'USDB' {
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
  get partnerFeeId(): string | null {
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
  microUsdcToCents(amountUsdc: number): number {
    return Math.round(amountUsdc / 10_000);
  }

  // ─── Métodos crus (rotas de hoje) ─────────────────────────────────────────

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
  payinQuoteForDto(
    rail: RampRail,
    dto: FiatAmountInput & PayerRulesInput,
    walletRef: string,
  ): Promise<BlindPayPayinQuote> {
    return this.payinQuote(
      rail,
      walletRef,
      resolveFiatAmount(rail, dto),
      buildPayerRules(rail, dto),
    );
  }

  payinQuote(
    rail: RampRail,
    walletRef: string,
    amount: ResolvedFiatAmount,
    payerRules?: BlindPayPayerRules,
  ): Promise<BlindPayPayinQuote> {
    const params = {
      blockchain_wallet_id: walletRef,
      token: this.rampToken,
      partner_fee_id: this.partnerFeeId,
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

  payoutQuote(
    bankAccountRef: string,
    usdCents: number,
    coverFees = false,
  ): Promise<BlindPayPayoutQuote> {
    return this.blindpay.createPayoutQuote({
      bank_account_id: bankAccountRef,
      currency_type: 'sender',
      network: this.network,
      token: this.rampToken,
      request_amount: usdCents,
      cover_fees: coverFees,
      partner_fee_id: this.partnerFeeId,
    });
  }

  /**
   * Pedido de autorização da moeda do saque, só se a carteira ainda não a
   * tem. A BlindPay devolve o pedido mesmo com a moeda já autorizada, e o app
   * pediria a assinatura duas vezes.
   */
  async trustlineXdrIfMissing(address: string): Promise<string | null> {
    const token = this.rampToken;
    const issuer =
      token === 'USDC' && this.network === 'stellar'
        ? this.stellar.getUsdcIssuer()
        : undefined;
    if (await this.stellar.hasTrustlineToCode(address, token, issuer)) {
      return null;
    }
    return this.blindpay.createAssetTrustline(address);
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

  // ─── Interface neutra ─────────────────────────────────────────────────────

  async quoteDeposit(params: {
    rail: RampRail;
    walletRef: string;
    amount: ResolvedFiatAmount;
    payerRules?: BlindPayPayerRules;
  }): Promise<ProviderQuote> {
    const quote = await this.payinQuote(
      params.rail,
      params.walletRef,
      params.amount,
      params.payerRules,
    );
    return {
      quoteRef: quote.id,
      fiatMinor: quote.sender_amount,
      usdCents: quote.receiver_amount,
      ...this.quoteRatesAndFees(quote),
    };
  }

  async createDeposit(params: { rail: RampRail; quoteRef: string }) {
    const payin = await this.blindpay.createPayinStellar({
      payin_quote_id: params.quoteRef,
    });
    return createdDeposit(params.rail, payin);
  }

  /**
   * O depósito criado com esta cotação, quando a resposta da criação se
   * perdeu. A cotação vale um pedido só, e ele está entre os do cliente.
   */
  async findDeposit(params: {
    rail: RampRail;
    quoteRef: string;
    customerRef: string;
  }) {
    const payins = await this.blindpay.listPayins(params.customerRef);
    const found = payins.find((p) => p.payin_quote_id === params.quoteRef);
    if (!found) return null;
    return createdDeposit(params.rail, await this.blindpay.getPayin(found.id));
  }

  /** O saque criado com esta cotação, entre os do cliente. */
  async findWithdrawalRef(params: {
    quoteRef: string;
    customerRef: string;
  }): Promise<string | null> {
    const payouts = await this.blindpay.listPayouts(params.customerRef);
    return payouts.find((p) => p.quote_id === params.quoteRef)?.id ?? null;
  }

  async getDeposit(params: {
    rail: RampRail;
    depositRef: string;
  }): Promise<ProviderDepositState> {
    const payin = await this.blindpay.getPayin(params.depositRef);
    const status = mapPayinStatus(payin.status, payin.tracking_payment?.step);
    return {
      status,
      instructions: extractPaymentInstructions(params.rail.payinMethod, payin),
      failureCode: isFailedRampStatus(status)
        ? depositFailureCode(payin.tracking_payment?.step)
        : null,
    };
  }

  async quoteWithdrawal(params: {
    bankAccountRef: string;
    usdCents: number;
  }): Promise<ProviderQuote> {
    const quote = await this.payoutQuote(
      params.bankAccountRef,
      params.usdCents,
    );
    return {
      quoteRef: quote.id,
      fiatMinor: quote.receiver_amount,
      usdCents: quote.sender_amount,
      ...this.quoteRatesAndFees(quote),
    };
  }

  async prepareWithdrawal(params: { quoteRef: string; senderAddress: string }) {
    const trustlineXdr = await this.trustlineXdrIfMissing(params.senderAddress);
    const delegation = await this.blindpay.prepareStellarDelegation(
      params.quoteRef,
      params.senderAddress,
    );
    return { delegationXdr: delegation.transaction_hash, trustlineXdr };
  }

  async submitWithdrawal(params: {
    quoteRef: string;
    senderAddress: string;
    signedXdr: string;
  }) {
    const payout = await this.blindpay.createPayoutStellar({
      quote_id: params.quoteRef,
      sender_wallet_address: params.senderAddress,
      signed_transaction: params.signedXdr,
    });
    return { withdrawalRef: payout.id };
  }

  async getWithdrawal(params: {
    withdrawalRef: string;
  }): Promise<ProviderWithdrawalState> {
    const payout = await this.blindpay.getPayout(params.withdrawalRef);
    const status = mapPayoutStatus(payout.status);
    return {
      status,
      estimatedArrival:
        payout.tracking_payment?.estimated_time_of_arrival ?? null,
      failureCode: isFailedRampStatus(status)
        ? withdrawalFailureCode(payout.tracking_payment?.provider_status)
        : null,
    };
  }

  translateError(error: unknown): unknown {
    if (!(error instanceof BlindPayUpstreamError)) return error;
    const body = error.getResponse() as BlindPayErrorBody;
    if (
      TRANSIENT_CODES.has(body.code) ||
      TRANSIENT_MESSAGES.has(body.message)
    ) {
      return new ServiceUnavailableException({
        statusCode: 503,
        code: 'RAMP_PROVIDER_UNAVAILABLE',
        message:
          'O serviço de pagamento não respondeu. Tente de novo em instantes.',
      });
    }
    // Cada cotação vale um pedido só: a BlindPay recusa a segunda chamada,
    // também com as duas ao mesmo tempo (conferido no sandbox em 10/12/2026).
    if (
      body.upstreamCode === 'QUOTES_ALREADY_USED' ||
      body.message === 'quote_already_used'
    ) {
      return new ConflictException({
        statusCode: 409,
        code: RAMP_QUOTE_USED,
        message: 'Esta cotação já foi usada. Faça uma nova.',
      });
    }
    if (
      body.upstreamCode === 'FEES_PARTNER_FEE_EXCEEDED' ||
      body.message === 'partner_fee_exceeded'
    ) {
      return new BadRequestException({
        statusCode: 400,
        code: 'RAMP_AMOUNT_BELOW_MIN',
        message: 'O valor não cobre as taxas.',
      });
    }
    // Os campos do provedor ficam de fora: vêm com o nome e o texto dele.
    return new BadRequestException({
      statusCode: 400,
      code: 'RAMP_PROVIDER_REJECTED',
      message: 'O serviço de pagamento recusou a operação.',
    });
  }

  /**
   * O câmbio da BlindPay vem em centavos da moeda local por dólar: 1982.1
   * são 19,821 pesos. Conferido no sandbox contra os próprios valores da
   * cotação (250 pesos ÷ 12,00 dólares brutos = 20,83). A taxa do PigFi já
   * está dentro do câmbio aplicado; a do provedor sai depois dele.
   */
  private quoteRatesAndFees(quote: BlindPayPayinQuote | BlindPayPayoutQuote) {
    return {
      commercialRate: minorRateToWhole(quote.commercial_quotation),
      appliedRate: minorRateToWhole(quote.blindpay_quotation),
      providerFeeUsdCents:
        (quote.flat_fee ?? 0) + (quote.billing_fee_amount ?? 0),
      partnerFeeUsdCents: quote.partner_fee_amount ?? 0,
      expiresAt: new Date(quote.expires_at),
    };
  }
}

function minorRateToWhole(rate: number): number {
  return Math.round(rate * 10_000) / 1_000_000;
}

/** O depósito na forma da interface neutra, como a criação devolve. */
function createdDeposit(rail: RampRail, payin: BlindPayPayin) {
  return {
    depositRef: payin.id,
    status: mapPayinStatus(payin.status, payin.tracking_payment?.step),
    instructions: extractPaymentInstructions(rail.payinMethod, payin),
    pixCode: rail.payinMethod === 'pix' ? payin.pix_code : null,
  };
}
