import { BadRequestException } from '@nestjs/common';
import type { CreateReceiverDto } from './dto/ramp.dto';
import type { CreateReceiverParams } from '../blindpay/dto/blindpay.dto';

/**
 * Only creation of a new customer (including retry after rejection) is
 * affected. Never infer nationality from residence or document number from CPF.
 * Avoid sending PII in validation errors or persisting extra profile fields.
 */
export function buildBlindPayKycProfile(
  dto: CreateReceiverDto,
): Partial<CreateReceiverParams> {
  if ((dto.type ?? 'individual') !== 'individual') return {};
  const missing: string[] = [];
  const required = (key: keyof CreateReceiverDto) => {
    const value = dto[key];
    if (typeof value !== 'string' || !value.trim()) missing.push(key);
  };
  required('nationality');
  required('idDocNumber');
  if (dto.nationality === 'BR') {
    for (const key of [
      'sourceOfFundsDocType',
      'sourceOfWealth',
      'occupation',
      'estimatedAnnualRevenue',
      'accountPurpose',
      'expectedMonthlyVolume',
      'proofOfAddressDocType',
      'proofOfAddressDocFile',
    ] as const)
      required(key);
  }
  if (dto.accountPurpose === 'other') required('accountPurposeOther');
  if (missing.length)
    throw new BadRequestException({
      code: 'BLINDPAY_KYC_PROFILE_REQUIRED',
      message:
        'Complete os dados de identificação e perfil solicitados pela BlindPay.',
      fields: missing,
    });
  return {
    nationality: dto.nationality,
    id_doc_number: dto.idDocNumber?.trim(),
    source_of_funds_doc_type: dto.sourceOfFundsDocType,
    source_of_wealth: dto.sourceOfWealth,
    occupation: dto.occupation?.trim(),
    estimated_annual_revenue: dto.estimatedAnnualRevenue,
    account_purpose: dto.accountPurpose,
    account_purpose_other:
      dto.accountPurpose === 'other'
        ? dto.accountPurposeOther?.trim()
        : undefined,
    expected_monthly_volume: dto.expectedMonthlyVolume,
    proof_of_address_doc_type: dto.proofOfAddressDocType,
    proof_of_address_doc_file: dto.proofOfAddressDocFile,
  };
}
