/**
 * Formatos da API nova da Etherfuse (v2), só o que o PigFi usa. Conferidos na
 * especificação publicada (docs.etherfuse.com, openapi-v2) em 08/12/2026.
 * Valores em dinheiro chegam como texto decimal ("1000.50").
 */

// ─── Cadastro ─────────────────────────────────────────────────────────────────

export interface EtherfuseCreateOrganization {
  id: string;
  accountType: 'personal';
  displayName: string;
  userInfo: { displayName: string; email: string };
}

export interface EtherfuseVerificationAddress {
  street: string;
  city: string;
  /** Três letras (MEX). */
  country: string;
  region?: string;
  postalCode?: string;
  buildingNumber?: string;
  flatNumber?: string;
}

export interface EtherfuseSubmitVerification {
  firstName: string;
  lastName: string;
  /** AAAA-MM-DD. */
  dateOfBirth: string;
  /** No México, o RFC. */
  taxId: string;
  /** Três letras (MEX). */
  country: string;
  address: EtherfuseVerificationAddress;
  additionalInfo?: { curp?: string };
}

export type EtherfuseIdType = 'ID_CARD' | 'PASSPORT' | 'DRIVERS';

export type EtherfuseAddressProofType =
  | 'UTILITY_BILL'
  | 'BANK_STATEMENT'
  | 'TAX_BILL'
  | 'EMPLOYMENT_CERTIFICATE'
  | 'PROPERTY_DEED'
  | 'INVOICE';

export interface EtherfuseUploadFile {
  buffer: Buffer;
  filename: string;
  contentType: string;
}

export interface EtherfuseDocumentsUpload {
  idType?: EtherfuseIdType;
  idFront?: EtherfuseUploadFile;
  idBack?: EtherfuseUploadFile;
  proofOfAddress?: EtherfuseUploadFile;
  proofOfAddressType?: EtherfuseAddressProofType;
}

export type EtherfuseVerificationStatus =
  | 'notStarted'
  | 'inProgress'
  | 'submitted'
  | 'approved'
  | 'denied';

export type EtherfuseRequirementType =
  | 'emailConfirmation'
  | 'personalData'
  | 'identityDocument'
  | 'proofOfAddress'
  | 'selfie'
  | 'occupation'
  | 'customerAgreement';

/** Valor desconhecido conta como "em andamento". */
export type EtherfuseRequirementStatus =
  | 'satisfied'
  | 'pending'
  | 'awaitingReview'
  | 'actionRequired';

/**
 * Os valores conhecidos e qualquer outro: a Etherfuse pode acrescentar um
 * valor novo sem aviso, e ele não pode quebrar a leitura.
 */
export type OpenString<T extends string> = T | (string & {});

export interface EtherfuseRequirement {
  type: OpenString<EtherfuseRequirementType>;
  status: OpenString<EtherfuseRequirementStatus>;
  /** Só a pessoa resolve, na tela da Etherfuse. */
  requiresLaunch: boolean;
}

export interface EtherfuseKyc {
  organizationId: string;
  status: OpenString<EtherfuseVerificationStatus>;
  currentRejectionReason?: string | null;
  approvedAt?: string | null;
  needsWork?: boolean;
  userMessage?: string | null;
  /** Ausente logo depois dos dados pessoais, enquanto a Etherfuse decide. */
  requirements?: EtherfuseRequirement[] | null;
}

export interface EtherfuseOccupation {
  code: string;
  label: string;
}

// ─── Contas ───────────────────────────────────────────────────────────────────

export type EtherfuseAccountStatus =
  | 'pending'
  | 'ready'
  | 'disabled'
  | 'rejected';

export interface EtherfuseRailDirection {
  status: string;
  isDefault?: boolean;
}

export interface EtherfusePaymentAccount {
  id: string;
  kind: string;
  status: OpenString<EtherfuseAccountStatus>;
  label: string;
  rails: Record<
    string,
    {
      currency?: string;
      source: EtherfuseRailDirection | null;
      destination: EtherfuseRailDirection | null;
    }
  >;
  createdAt: string;
}

export type EtherfuseCreatePaymentAccount =
  | {
      kind: 'bank';
      label: string;
      accountDetails: { kind: 'clabe'; clabe: string };
      country: 'MX';
      currency: 'MXN';
      registrationInfo?: Record<string, string>;
    }
  | {
      kind: 'wallet';
      label: string;
      accountDetails: { kind: 'address'; address: string; chain: 'stellar' };
    };

// ─── Cotação e pedido ─────────────────────────────────────────────────────────

export interface EtherfuseCreateQuote {
  source: { type: 'stored'; id: string };
  destination: { type: 'stored'; id: string };
  sourceAmount: string;
  sourceAsset: string;
  destinationAsset: string;
  partnerFeeBpsOverride?: number;
}

export interface EtherfuseFee {
  type: string;
  amount: string;
  asset: string;
  bps: number | null;
}

export interface EtherfuseQuote {
  quoteId: string;
  sourceAmount: string;
  destinationAmount: string;
  sourceAsset: string;
  destinationAsset: string;
  rateAfterFees: string;
  rateBeforeFees: string;
  midMarketRate?: string;
  feeBps: number;
  feeAmount: string;
  fees: EtherfuseFee[];
  createdAt: string;
  expiresAt: string;
}

export type EtherfuseOrderStatus =
  | 'created'
  | 'funded'
  | 'sourcingLiquidity'
  | 'claimable'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'refunded';

export interface EtherfuseSpeiDestination {
  clabe: string;
  bankName: string;
  recipientName: string;
  expiresAt: string | null;
}

export interface EtherfuseChainDestination {
  address: string;
  memo?: string;
  preparedTransaction?: { transaction: string; refreshAfter: string | null };
  expiresAt: string | null;
}

export interface EtherfuseFundingInstructions {
  rail: string;
  fundingDeadline: string;
  reference?: string;
  destination?: Partial<EtherfuseSpeiDestination & EtherfuseChainDestination>;
}

export interface EtherfuseOrderAmount {
  paymentAccountId: string;
  amount: string;
  amountInFiat?: string;
  asset: string;
  rail: string;
}

export interface EtherfuseOrder {
  id: string;
  organizationId: string;
  status: OpenString<EtherfuseOrderStatus>;
  source: EtherfuseOrderAmount;
  destination: EtherfuseOrderAmount;
  fees: EtherfuseFee[];
  fundingInstructions: EtherfuseFundingInstructions | null;
  failure?: { code: string; message: string };
  returnedDeposits: unknown[];
  deliveryTransactionId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface EtherfuseSupportedAsset {
  symbol: string;
  asset: string;
}

// ─── Avisos ───────────────────────────────────────────────────────────────────

export type EtherfuseWebhookEventType =
  | 'orderUpdated'
  | 'paymentAccountUpdated'
  | 'kycUpdated'
  | 'kybUpdated';

export interface EtherfuseWebhookBase {
  event: OpenString<EtherfuseWebhookEventType>;
  eventId: string;
  occurredAt: string;
}

export interface EtherfuseOrderUpdated extends EtherfuseWebhookBase {
  event: 'orderUpdated';
  order: EtherfuseOrder;
}

export interface EtherfuseKycUpdated extends EtherfuseWebhookBase {
  event: 'kycUpdated';
  organizationId: string;
  kyc: {
    approved?: boolean;
    needsWork?: boolean;
    status?: string;
    userMessage?: string | null;
  };
}

export interface EtherfusePaymentAccountUpdated extends EtherfuseWebhookBase {
  event: 'paymentAccountUpdated';
  organizationId: string;
  paymentAccount: EtherfusePaymentAccount;
}

export interface EtherfuseWebhookSubscription {
  id: string;
  url: string;
  eventType: EtherfuseWebhookEventType;
  /** Só na criação. */
  secret?: string;
}
