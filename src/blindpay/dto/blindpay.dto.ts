import {
  NATIONALITIES,
  SOURCE_OF_WEALTH_TYPES,
  ANNUAL_REVENUE_BANDS,
  ACCOUNT_PURPOSES,
  MONTHLY_VOLUME_BANDS,
  type WalletPurpose,
  type WalletOwnerType,
} from './compliance';

// ─── Enums confirmados nos tipos do SDK oficial (@blindpay/node 6.2.1) ───────

export const SPEI_PROTOCOLS = ['clabe', 'debitcard', 'phonenum'] as const;
export type SpeiProtocol = (typeof SPEI_PROTOCOLS)[number];

export const SOURCE_OF_FUNDS_DOC_TYPES = [
  'business_income',
  'esops',
  'gambling_proceeds',
  'gifts',
  'government_benefits',
  'inheritance',
  'investment_loans',
  'investment_proceeds',
  'pension_retirement',
  'salary',
  'sale_of_assets_real_estate',
  'savings',
  'someone_else_funds',
] as const;
export type SourceOfFundsDocType = (typeof SOURCE_OF_FUNDS_DOC_TYPES)[number];

export const PURPOSES_OF_TRANSACTIONS = [
  'business_transactions',
  'charitable_donations',
  'investment_purposes',
  'payments_to_friends_or_family_abroad',
  'personal_or_living_expenses',
  'protect_wealth',
  'purchase_good_and_services',
  'receive_payment_for_freelancing',
  'receive_salary',
  'other',
] as const;
export type PurposeOfTransactions = (typeof PURPOSES_OF_TRANSACTIONS)[number];

/** Tipos do comprovante de endereço (enhanced), conforme a doc da BlindPay. */
export const PROOF_OF_ADDRESS_DOC_TYPES = [
  'UTILITY_BILL',
  'BANK_STATEMENT',
  'RENTAL_AGREEMENT',
  'TAX_DOCUMENT',
  'GOVERNMENT_CORRESPONDENCE',
] as const;
export type ProofOfAddressDocType = (typeof PROOF_OF_ADDRESS_DOC_TYPES)[number];

// ─── Receivers ───────────────────────────────────────────────────────────────

export interface CreateReceiverParams {
  type: 'individual' | 'business';
  /** 'light' não entra: a BlindPay sempre o recusa na criação de customer. */
  kyc_type: 'standard' | 'enhanced';
  email: string;
  country: string;
  first_name?: string;
  last_name?: string;
  legal_name?: string;
  tax_id?: string;
  phone_number?: string;
  // Standard KYC fields
  address_line_1?: string;
  address_line_2?: string;
  city?: string;
  state_province_region?: string;
  postal_code?: string;
  date_of_birth?: string;
  id_doc_country?: string;
  nationality?: (typeof NATIONALITIES)[number];
  id_doc_number?: string;
  source_of_wealth?: (typeof SOURCE_OF_WEALTH_TYPES)[number];
  occupation?: string;
  estimated_annual_revenue?: (typeof ANNUAL_REVENUE_BANDS)[number];
  account_purpose?: (typeof ACCOUNT_PURPOSES)[number];
  account_purpose_other?: string;
  expected_monthly_volume?: (typeof MONTHLY_VOLUME_BANDS)[number];

  id_doc_type?: 'PASSPORT' | 'ID_CARD' | 'DRIVERS';
  selfie_file?: string;
  id_doc_front_file?: string;
  id_doc_back_file?: string;
  /** Accepted Terms of Service ID — obtain via POST /ramp/tos */
  tos_id?: string;
  // Enhanced KYC fields. Enums conforme os tipos do SDK oficial
  // (@blindpay/node 6.2.1), já que a doc pública não os lista.
  source_of_funds_doc_type?: SourceOfFundsDocType;
  source_of_funds_doc_file?: string;
  purpose_of_transactions?: PurposeOfTransactions;
  /** Obrigatório quando purpose_of_transactions = 'other'. */
  purpose_of_transactions_explanation?: string;
  proof_of_address_doc_type?: ProofOfAddressDocType;
  proof_of_address_doc_file?: string;
}

/** Valores de kyc_status devolvidos pela BlindPay. */
export type BlindPayKycStatusValue =
  | 'verifying'
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'compliance_request'
  | 'approved_rfi';

export interface BlindPayReceiver {
  id: string;
  type: string;
  kyc_type: string;
  kyc_status: BlindPayKycStatusValue | null;
  email: string;
  first_name: string | null;
  last_name: string | null;
  legal_name: string | null;
  tax_id: string | null;
  country: string;
  created_at: string;
  /**
   * Feedback do compliance quando o KYC é rejeitado. O formato exato não é
   * documentado pela BlindPay — mantemos `unknown` e persistimos cru, em vez
   * de inventar um shape que pode não bater com o payload real.
   */
  kyc_warnings?: unknown;
  fraud_warnings?: unknown;
  /** Endereços dos arquivos do cadastro (privados: abrem só pelo presign). */
  id_doc_type?: string | null;
  id_doc_front_file?: string | null;
  id_doc_back_file?: string | null;
  selfie_file?: string | null;
  proof_of_address_doc_file?: string | null;
  source_of_funds_doc_file?: string | null;
  /**
   * Nascimento e endereço, como a pessoa deu. A Etherfuse recebe por trás os
   * do cadastro do México.
   */
  date_of_birth?: string | null;
  address_line_1?: string | null;
  address_line_2?: string | null;
  city?: string | null;
  state_province_region?: string | null;
  postal_code?: string | null;
}

/** Tipos de arquivo da pré-análise (`POST /v1/upload/analyze`). */
export type BlindPayAnalyzeType =
  | 'identity_document'
  | 'passport'
  | 'selfie'
  | 'proof_of_address';

/** Resultado da pré-análise: um sinal, não decide o cadastro. */
export interface BlindPayAnalyzeResult {
  approval_rate: 'low' | 'medium' | 'high';
  /** Frase curta em inglês. Não vai para o app. */
  description?: string;
}

export interface BlindPayPresignResult {
  file_url: string;
  expires_at: string;
}

// ─── RFI (Request for Information) ────────────────────────────────────────────

/** Um input que o compliance pediu. `key` é a chave usada no corpo da resposta. */
export interface BlindPayRfiField {
  key: string;
  label: string;
  required: boolean;
  /** Regex que o valor precisa satisfazer (ex.: `^https://[^\s]+$` para upload). */
  regex?: string;
  /** Presente → o campo é um dropdown e o valor deve ser um dos `value`. */
  items?: { label: string; value: string }[];
  /** `true` → o campo aceita um array de URLs (máx. 20). */
  multiple?: boolean;
}

/** Uma pergunta autocontida do compliance. `description` é para exibir verbatim. */
export interface BlindPayRfiSection {
  title: string;
  description: string;
  /** URL opcional de modelo/exemplo de documento. */
  supporting_document?: string;
  fields: BlindPayRfiField[];
}

export interface BlindPayRfi {
  id: string;
  customer_id: string;
  instance_id: string;
  status: 'pending' | 'submitted' | 'expired' | 'cancelled';
  request: BlindPayRfiSection[];
  response: Record<string, unknown>;
  /** Prazo de 27 dias. Estourar sem responder auto-rejeita o cliente. */
  expires_at: string;
  submitted_at: string | null;
  created_at: string;
}

/** Corpo flat da resposta, com as chaves vindas de `BlindPayRfiField.key`. */
export type BlindPayRfiResponseBody = Record<string, string | string[]>;

// ─── Bank Accounts ────────────────────────────────────────────────────────────

export interface CreatePixBankAccountParams {
  type: 'pix';
  name: string;
  pix_key?: string;
}

/** MX (MXN). spei_institution_code só é exigido para debitcard/phonenum. */
export interface CreateSpeiBankAccountParams {
  type: 'spei_bitso';
  name: string;
  beneficiary_name: string;
  spei_protocol: SpeiProtocol;
  spei_clabe: string;
  /** `null` quando o protocolo não exige (o SDK oficial manda a chave sempre). */
  spei_institution_code: string | null;
}

/** AR (ARS). */
export interface CreateTransfersBankAccountParams {
  type: 'transfers_bitso';
  name: string;
  beneficiary_name: string;
  transfers_type: 'CVU' | 'CBU' | 'ALIAS';
  transfers_account: string;
}

/** CO (COP). */
export interface CreateAchCopBankAccountParams {
  type: 'ach_cop_bitso';
  name: string;
  ach_cop_beneficiary_first_name: string;
  ach_cop_beneficiary_last_name: string;
  ach_cop_document_id: string;
  ach_cop_document_type: 'CC' | 'CE' | 'NIT' | 'PASS' | 'PEP';
  ach_cop_email: string;
  ach_cop_bank_code: string;
  ach_cop_bank_account: string;
  account_type: 'checking' | 'saving';
}

/** receiver_id is passed in the URL path, not in the body */
export type CreateBankAccountParams =
  | CreatePixBankAccountParams
  | CreateSpeiBankAccountParams
  | CreateTransfersBankAccountParams
  | CreateAchCopBankAccountParams;

export interface BlindPayBankAccount {
  id: string;
  receiver_id: string;
  type: string;
  name: string;
  pix_key: string | null;
  beneficiary_name?: string | null;
  spei_protocol?: string | null;
  spei_clabe?: string | null;
  spei_institution_code?: string | null;
  transfers_type?: string | null;
  transfers_account?: string | null;
  ach_cop_beneficiary_first_name?: string | null;
  ach_cop_beneficiary_last_name?: string | null;
  ach_cop_document_id?: string | null;
  ach_cop_document_type?: string | null;
  ach_cop_email?: string | null;
  ach_cop_bank_code?: string | null;
  ach_cop_bank_account?: string | null;
  account_type?: string | null;
  created_at: string;
}

// ─── Blockchain Wallets ───────────────────────────────────────────────────────

/** receiver_id is passed in the URL path, not in the body */
export interface CreateBlockchainWalletParams {
  name: string;
  network: 'stellar' | 'stellar_testnet';
  address?: string;
  is_account_abstraction?: boolean;
  /** Never default this retired property for a fresh wallet. */
  is_self_custody?: boolean;
  owner_type?: WalletOwnerType;
  payin_purpose?: WalletPurpose;
  payout_purpose?: WalletPurpose;
  psav?: string;
  exchange_name?: string;
  country?: string;
  holder_type?: 'individual' | 'business';
  holder_relationship?: 'same_economic_group' | 'other';
}

export type WalletDeclaration = Pick<
  CreateBlockchainWalletParams,
  | 'owner_type'
  | 'payin_purpose'
  | 'payout_purpose'
  | 'psav'
  | 'exchange_name'
  | 'country'
  | 'holder_type'
  | 'holder_relationship'
>;

export interface BlindPayBlockchainWallet {
  id: string;
  receiver_id?: string;
  customer_id?: string;
  owner_type?: WalletOwnerType | null;
  payin_purpose?: WalletPurpose | null;
  payout_purpose?: WalletPurpose | null;
  psav?: string | null;
  exchange_name?: string | null;
  country?: string | null;
  holder_type?: 'individual' | 'business' | null;
  holder_relationship?: 'same_economic_group' | 'other' | null;
  name: string;
  network: string;
  address: string | null;
  /** `null` nas wallets registradas antes de o campo passar a ser enviado. */
  is_self_custody: boolean | null;
  created_at: string;
}

// ─── Payout Quotes ────────────────────────────────────────────────────────────

export interface CreatePayoutQuoteParams {
  bank_account_id: string;
  /** currency_type: 'sender' means request_amount is the USDC amount sender sends */
  currency_type: 'sender' | 'receiver';
  network: 'stellar' | 'stellar_testnet';
  token: 'USDC' | 'USDT' | 'USDB';
  /**
   * Amount in cents (BlindPay API: "1000 represents 10.00, 2050 represents
   * 20.50") — NOT micro-USDC. Callers holding a micro-USDC amount (the
   * convention everywhere else in this codebase) must convert first, e.g.
   * `RampService.microUsdcToCents`.
   */
  request_amount: number;
  /** If true, sender pays all fees; if false, receiver pays fees */
  cover_fees?: boolean;
  /** Partner fee ID from the BlindPay dashboard. Omit/null uses the instance default. */
  partner_fee_id?: string | null;
}

export interface BlindPayPayoutQuote {
  id: string;
  /** Amount sender sends in micro-token units */
  sender_amount: number;
  /** Amount receiver gets in fiat cents (BRL centavos) */
  receiver_amount: number;
  commercial_quotation: number;
  blindpay_quotation: number;
  flat_fee: number;
  partner_fee_amount: number;
  billing_fee_amount: number;
  expires_at: number;
  contract: {
    address: string;
    network: { chainId: number; name: string };
  } | null;
}

// ─── Stellar Delegation ───────────────────────────────────────────────────────

export interface PrepareStelllarDelegationParams {
  instance_id: string;
  quote_id: string;
  sender_wallet_address: string;
}

export interface StellarDelegationResult {
  /**
   * Unsigned XDR envelope returned by BlindPay's /payouts/stellar/authorize.
   * Despite the field name, this is a base64-encoded Stellar transaction XDR
   * that must be signed by the user's wallet before submitting the payout.
   */
  transaction_hash: string;
}

// ─── Payouts ─────────────────────────────────────────────────────────────────

export interface CreatePayoutStellarParams {
  quote_id: string;
  sender_wallet_address: string;
  /** Signed XDR transaction returned after signing the delegation */
  signed_transaction?: string;
}

/**
 * Etapa de acompanhamento da BlindPay. No depósito, `tracking_payment` fica
 * `on_hold` até o dinheiro chegar; no saque, traz a previsão de chegada.
 */
export interface BlindPayTrackingStep {
  step?: string | null;
  status?: string | null;
  /** No saque, `failed` quando o banco recusou a transferência. */
  provider_status?: string | null;
  estimated_time_of_arrival?: string | null;
}

export interface BlindPayPayout {
  id: string;
  status: 'processing' | 'on_hold' | 'failed' | 'refunded' | 'completed';
  quote_id: string;
  sender_wallet_address: string;
  tracking_payment?: BlindPayTrackingStep | null;
  created_at: string;
}

// ─── Payin Quotes ─────────────────────────────────────────────────────────────

export interface CreatePayinQuoteParams {
  blockchain_wallet_id: string;
  /** currency_type: 'sender' means request_amount is the BRL amount sender pays */
  currency_type: 'sender' | 'receiver';
  token: 'USDC' | 'USDT' | 'USDB';
  /** BR pix · MX spei · AR transfers · CO pse. A moeda é inferida pelo método. */
  payment_method: 'pix' | 'spei' | 'transfers' | 'pse';
  /** Amount in fiat cents (e.g. R$10.00 = 1000) */
  request_amount: number;
  /** Partner fee ID from the BlindPay dashboard. Omit/null uses the instance default. */
  partner_fee_id?: string | null;
  /** Exigido por transfers (AR) e pse (CO); omitido nos demais métodos. */
  payer_rules?: BlindPayPayerRules;
}

export interface TransfersPayerRules {
  /** CUIT/CUIL de quem pode pagar, ex.: 20-12345678-6. */
  transfers_allowed_tax_id: string;
}

export interface PsePayerRules {
  pse_full_name: string;
  pse_document_type: 'CC' | 'NIT';
  pse_document_number: string;
  pse_email: string;
  pse_phone: string;
  pse_bank_code: string;
}

export type BlindPayPayerRules = TransfersPayerRules | PsePayerRules;

export interface BlindPayPayinQuote {
  id: string;
  /** Amount of stablecoin the wallet will receive */
  receiver_amount: number;
  /** Amount in fiat cents (BRL centavos) the sender must send */
  sender_amount: number;
  commercial_quotation: number;
  blindpay_quotation: number;
  flat_fee: number;
  partner_fee_amount: number;
  billing_fee_amount: number;
  expires_at: number;
}

// ─── Payins ──────────────────────────────────────────────────────────────────

export interface CreatePayinParams {
  payin_quote_id: string;
}

export interface BlindPayPayin {
  id: string;
  status: 'processing' | 'on_hold' | 'failed' | 'refunded' | 'completed';
  payin_quote_id: string;
  pix_code: string | null;
  memo_code: string | null;
  /** SPEI (MX): CLABE para onde o usuário transfere. */
  clabe?: string | null;
  /** PSE (CO): link de pagamento do banco. */
  pse_payment_link?: string | null;
  tracking_transaction?: {
    transfers_instruction?: { account?: string | null; type?: string | null };
    pse_instruction?: { payment_link?: string | null };
  } | null;
  tracking_payment?: BlindPayTrackingStep | null;
  created_at: string;
}

// ─── Webhooks ─────────────────────────────────────────────────────────────────

export interface BlindPayWebhookPayin {
  webhook_event:
    | 'payin.new'
    | 'payin.completed'
    | 'payin.failed'
    | 'payin.refunded';
  id: string;
  status: string;
  pix_code: string | null;
}

export interface BlindPayWebhookPayout {
  webhook_event: 'payout.new' | 'payout.completed' | 'payout.failed';
  id: string;
  status: string;
}

/**
 * `customer.update` dispara em toda mudança de kyc_status — é o único aviso
 * proativo que a BlindPay dá de aprovação, rejeição ou abertura de RFI.
 * `id` é o customer (`re_...`), não o id local.
 */
export interface BlindPayWebhookCustomer {
  webhook_event: 'customer.new' | 'customer.update' | 'customer.delete';
  id: string;
  instance_id?: string;
  kyc_status?: BlindPayKycStatusValue;
  kyc_warnings?: unknown;
  fraud_warnings?: unknown;
  first_name?: string | null;
  last_name?: string | null;
}

export type BlindPayWebhookEvent =
  | BlindPayWebhookPayin
  | BlindPayWebhookPayout
  | BlindPayWebhookCustomer;
