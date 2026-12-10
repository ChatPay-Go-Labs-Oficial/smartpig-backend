import type { RampStatus } from '@prisma/client';
import type { RampRail } from '../ramp-rails';
import type {
  PaymentInstructions,
  ResolvedFiatAmount,
} from '../ramp-rail-validation';
import type { BlindPayPayerRules } from '../../blindpay/dto/blindpay.dto';
import type { RampProvider } from '../ramp-capabilities.service';
import type { RampFailureCode } from '../ramp-status';

/**
 * Cotação normalizada, igual para qualquer provedor. Valores em unidades
 * menores: centavos da moeda local e de dólar. Câmbio em moeda local por dólar.
 */
export interface ProviderQuote {
  /** Id da cotação no provedor. Não sai do backend. */
  quoteRef: string;
  fiatMinor: number;
  usdCents: number;
  commercialRate: number;
  appliedRate: number;
  /** Taxas do provedor (fixa e de cobrança), em centavos de dólar. */
  providerFeeUsdCents: number;
  /** Taxa do PigFi, cobrada pelo provedor, em centavos de dólar. */
  partnerFeeUsdCents: number;
  expiresAt: Date;
}

export interface ProviderDepositState {
  status: RampStatus;
  instructions: PaymentInstructions | null;
  /** Na consulta, quando falhou ou foi estornado. */
  failureCode?: RampFailureCode | null;
  /**
   * Entregue como saldo a resgatar em nome da carteira, porque ela não tinha o
   * dólar digital autorizado. Segue "processando"; ninguém resgata sozinho.
   */
  awaitingClaim?: boolean;
}

export interface ProviderWithdrawalState {
  status: RampStatus;
  /** Previsão de chegada, como o provedor manda (ex.: "30 min"). */
  estimatedArrival: string | null;
  /** Quando falhou ou foi estornado. */
  failureCode?: RampFailureCode | null;
}

/**
 * O que um provedor de rampa faz. A BlindPay é a primeira; a Etherfuse entra
 * no México pela mesma porta. As referências (`walletRef`, `bankAccountRef`)
 * são os ids do provedor guardados no cadastro da pessoa. `customerRef` é o
 * cliente no provedor, para quem pede (a Etherfuse: tudo fica sob o cliente).
 */
export interface RampProviderAdapter {
  readonly id: RampProvider;

  quoteDeposit(params: {
    rail: RampRail;
    walletRef: string;
    amount: ResolvedFiatAmount;
    payerRules?: BlindPayPayerRules;
    /** Etherfuse: a CLABE de onde o dinheiro sai. */
    bankAccountRef?: string;
    customerRef?: string;
  }): Promise<ProviderQuote>;

  createDeposit(params: {
    rail: RampRail;
    quoteRef: string;
    customerRef?: string;
  }): Promise<
    ProviderDepositState & {
      depositRef: string;
      /** Código Pix, que a tabela de hoje guarda à parte. */
      pixCode: string | null;
    }
  >;

  getDeposit(params: {
    rail: RampRail;
    depositRef: string;
    customerRef?: string;
  }): Promise<ProviderDepositState>;

  quoteWithdrawal(params: {
    bankAccountRef: string;
    usdCents: number;
    /** Etherfuse: a carteira de onde o dinheiro sai. */
    walletRef?: string;
    customerRef?: string;
  }): Promise<ProviderQuote>;

  /** O que a pessoa assina para o saque sair da carteira dela. */
  prepareWithdrawal(params: {
    quoteRef: string;
    senderAddress: string;
    customerRef?: string;
  }): Promise<{ delegationXdr: string; trustlineXdr: string | null }>;

  submitWithdrawal(params: {
    quoteRef: string;
    senderAddress: string;
    signedXdr: string;
    /** A transação que o backend montou, para conferir a assinada. */
    expectedXdr?: string;
    customerRef?: string;
  }): Promise<{ withdrawalRef: string; txHash?: string }>;

  getWithdrawal(params: {
    withdrawalRef: string;
    customerRef?: string;
  }): Promise<ProviderWithdrawalState>;

  /** Erro do provedor no formato neutro (código que o app traduz). */
  translateError(error: unknown): unknown;
}
