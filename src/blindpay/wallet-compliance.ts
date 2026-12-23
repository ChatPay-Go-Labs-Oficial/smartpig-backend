import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  NATIONALITIES,
  WALLET_PURPOSES,
  type WalletPurpose,
} from './dto/compliance';
import type {
  BlindPayBlockchainWallet,
  WalletDeclaration,
} from './dto/blindpay.dto';

/** 25 December 00:00 São Paulo = 03:00 UTC. Existing non-BR rails untouched. */
export const BR_WALLET_ENFORCEMENT_AT = Date.parse('2026-12-25T03:00:00Z');
export const requiresWalletDeclaration = (country: string, now = Date.now()) =>
  country === 'BR' && now >= BR_WALLET_ENFORCEMENT_AT;

export function declarationRequired(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: 'BLINDPAY_WALLET_DECLARATION_REQUIRED',
    message:
      'Confirme a titularidade e as finalidades da carteira antes de usar o Pix.',
  });
}

export function explicitOwnDeclaration(input: {
  ownerType?: string;
  payinPurpose?: WalletPurpose;
  payoutPurpose?: WalletPurpose;
}): WalletDeclaration | undefined {
  const { ownerType, payinPurpose, payoutPurpose } = input;
  if (
    ownerType === undefined &&
    payinPurpose === undefined &&
    payoutPurpose === undefined
  )
    return undefined;
  if (
    ownerType !== 'self_custody' ||
    !payinPurpose ||
    !payoutPurpose ||
    !WALLET_PURPOSES.includes(payinPurpose) ||
    !WALLET_PURPOSES.includes(payoutPurpose)
  ) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'BLINDPAY_WALLET_DECLARATION_REQUIRED',
      message: 'Declare a titularidade e ambas as finalidades da carteira.',
    });
  }
  return {
    owner_type: ownerType,
    payin_purpose: payinPurpose,
    payout_purpose: payoutPurpose,
  };
}

/**
 * Only use with responses from /customers/{customerId}/blockchain-wallets.
 * BlindPay scopes these resources by URL and may omit both parent ID fields.
 * Any explicit parent ID, if present, must still match the requested customer.
 */
export function matchingRemoteWallet(
  wallets: BlindPayBlockchainWallet[],
  customerId: string,
  address: string,
  network: string,
  walletId?: string,
): BlindPayBlockchainWallet | undefined {
  return wallets.find(
    (w) =>
      !!customerId &&
      (w.customer_id === undefined || w.customer_id === customerId) &&
      (w.receiver_id === undefined || w.receiver_id === customerId) &&
      typeof w.id === 'string' &&
      w.id.length > 0 &&
      w.address === address &&
      w.network === network &&
      (!walletId || w.id === walletId),
  );
}

export function completeWalletDeclaration(
  w?: BlindPayBlockchainWallet,
): boolean {
  if (
    !w?.owner_type ||
    !w.payin_purpose ||
    !w.payout_purpose ||
    !WALLET_PURPOSES.includes(w.payin_purpose) ||
    !WALLET_PURPOSES.includes(w.payout_purpose)
  )
    return false;
  const validCountry =
    !!w.country &&
    NATIONALITIES.includes(w.country as (typeof NATIONALITIES)[number]);
  const validExchange =
    !!w.exchange_name?.trim() && w.exchange_name.trim().length <= 120;
  switch (w.owner_type) {
    case 'self_custody':
      return true;
    // The provider directory remains authoritative for the PSAV's current authorization.
    case 'brazilian_psav':
      return w.psav === 'other'
        ? validExchange
        : !!w.psav && /^\d{8}$/.test(w.psav);
    case 'international_exchange':
      return validExchange && validCountry;
    case 'third_party':
      return (
        validCountry &&
        ['individual', 'business'].includes(w.holder_type ?? '') &&
        ['same_economic_group', 'other'].includes(w.holder_relationship ?? '')
      );
    default:
      return false;
  }
}
export function walletComplianceView(w?: BlindPayBlockchainWallet) {
  return {
    complete: completeWalletDeclaration(w),
    registered: !!w,
    ownerType: w?.owner_type ?? null,
    payinPurpose: w?.payin_purpose ?? null,
    payoutPurpose: w?.payout_purpose ?? null,
  };
}
