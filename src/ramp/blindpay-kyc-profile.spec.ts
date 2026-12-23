import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { buildBlindPayKycProfile } from './blindpay-kyc-profile';
import { CreateReceiverDto } from './dto/ramp.dto';

const base = {
  userId: 'fake-user',
  email: 'test@example.com',
  taxId: 'fake-tax',
};
const brazil = {
  ...base,
  nationality: 'BR' as const,
  idDocNumber: 'DOC123',
  sourceOfFundsDocType: 'salary' as const,
  sourceOfWealth: 'salary_or_wages' as const,
  occupation: 'Employee',
  estimatedAnnualRevenue: '0_99999' as const,
  accountPurpose: 'investment_purposes' as const,
  expectedMonthlyVolume: 'under_1k' as const,
  proofOfAddressDocType: 'UTILITY_BILL' as const,
  proofOfAddressDocFile: 'https://example.com/proof.pdf',
};
describe('BlindPay 18 Dec individual KYC profile', () => {
  it('requires explicit nationality and actual document ID, never uses CPF or country as fallback', () => {
    expect(() => buildBlindPayKycProfile({ ...base, country: 'BR' })).toThrow(
      'Complete os dados',
    );
  });
  it('requires Brazilian profile based on nationality, not rail or residence', () => {
    expect(() =>
      buildBlindPayKycProfile({
        ...base,
        country: 'MX',
        nationality: 'BR',
        idDocNumber: 'DOC',
      }),
    ).toThrow('Complete os dados');
    expect(
      buildBlindPayKycProfile({
        ...base,
        country: 'BR',
        nationality: 'US',
        idDocNumber: 'DOC',
      }),
    ).toMatchObject({ nationality: 'US', id_doc_number: 'DOC' });
  });
  it('maps all mandatory Brazilian fields independently of tax ID', () => {
    expect(buildBlindPayKycProfile(brazil)).toMatchObject({
      nationality: 'BR',
      id_doc_number: 'DOC123',
      source_of_funds_doc_type: 'salary',
      source_of_wealth: 'salary_or_wages',
      occupation: 'Employee',
      estimated_annual_revenue: '0_99999',
      account_purpose: 'investment_purposes',
      expected_monthly_volume: 'under_1k',
      proof_of_address_doc_type: 'UTILITY_BILL',
      proof_of_address_doc_file: 'https://example.com/proof.pdf',
    });
  });
  it.each([
    'sourceOfFundsDocType',
    'sourceOfWealth',
    'occupation',
    'estimatedAnnualRevenue',
    'accountPurpose',
    'expectedMonthlyVolume',
    'proofOfAddressDocType',
    'proofOfAddressDocFile',
  ] as const)('rejects missing %s', (key) => {
    expect(() =>
      buildBlindPayKycProfile({ ...brazil, [key]: undefined }),
    ).toThrow('Complete os dados');
  });
  it('requires a description of other account purpose', () => {
    expect(() =>
      buildBlindPayKycProfile({ ...brazil, accountPurpose: 'other' }),
    ).toThrow('Complete os dados');
  });
  it('accepts API enum values at the DTO boundary and rejects fabricated values', () => {
    expect(
      validateSync(plainToInstance(CreateReceiverDto, brazil), {
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    ).toEqual([]);
    for (const invalid of [
      { nationality: 'XX' },
      { accountPurpose: 'fake' },
      { idDocNumber: 'x'.repeat(65) },
      { proofOfAddressDocFile: 'http://example.com/a.pdf' },
    ]) {
      expect(
        validateSync(
          plainToInstance(CreateReceiverDto, { ...brazil, ...invalid }),
        ),
      ).not.toEqual([]);
    }
  });
});
