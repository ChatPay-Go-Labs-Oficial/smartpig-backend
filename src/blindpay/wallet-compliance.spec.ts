import {
  completeWalletDeclaration,
  explicitOwnDeclaration,
  matchingRemoteWallet,
  requiresWalletDeclaration,
} from './wallet-compliance';
import type { BlindPayBlockchainWallet } from './dto/blindpay.dto';
const wallet: BlindPayBlockchainWallet = {
  id: 'wallet',
  customer_id: 'customer',
  address: 'GADDRESS',
  network: 'stellar_testnet',
  name: 'test',
  created_at: '2026-12-23',
  is_self_custody: true,
  owner_type: 'self_custody',
  payin_purpose: 'transfer_between_own_accounts',
  payout_purpose: 'investment_in_virtual_assets',
};
describe('Pix wallet declarations', () => {
  it('enforces only for BR starting at midnight São Paulo', () => {
    expect(
      requiresWalletDeclaration('BR', Date.parse('2026-12-25T02:59:59.999Z')),
    ).toBe(false);
    expect(
      requiresWalletDeclaration('BR', Date.parse('2026-12-25T03:00:00Z')),
    ).toBe(true);
    for (const country of ['CO', 'MX', 'AR'])
      expect(requiresWalletDeclaration(country, Date.parse('2026-12-26'))).toBe(
        false,
      );
  });
  it('requires both actual purposes, not a legacy flag', () => {
    expect(completeWalletDeclaration(wallet)).toBe(true);
    expect(completeWalletDeclaration({ ...wallet, owner_type: null })).toBe(
      false,
    );
    expect(completeWalletDeclaration({ ...wallet, payin_purpose: null })).toBe(
      false,
    );
    expect(completeWalletDeclaration({ ...wallet, payout_purpose: null })).toBe(
      false,
    );
  });
  it('preserves valid owner-specific declarations', () => {
    expect(
      completeWalletDeclaration({
        ...wallet,
        owner_type: 'international_exchange',
        country: 'US',
        exchange_name: 'Example',
      }),
    ).toBe(true);
    expect(
      completeWalletDeclaration({
        ...wallet,
        owner_type: 'international_exchange',
        country: 'US',
      }),
    ).toBe(false);
    expect(
      completeWalletDeclaration({
        ...wallet,
        owner_type: 'third_party',
        country: 'BR',
        holder_type: 'individual',
        holder_relationship: 'other',
      }),
    ).toBe(true);
  });
  it('requires matching provider customer, address, network and known ID', () => {
    expect(
      matchingRemoteWallet(
        [wallet],
        'customer',
        'GADDRESS',
        'stellar_testnet',
        'wallet',
      ),
    ).toBe(wallet);
    expect(
      matchingRemoteWallet(
        [wallet],
        'other',
        'GADDRESS',
        'stellar_testnet',
        'wallet',
      ),
    ).toBeUndefined();
    expect(
      matchingRemoteWallet(
        [wallet],
        'customer',
        'GOTHER',
        'stellar_testnet',
        'wallet',
      ),
    ).toBeUndefined();
    expect(
      matchingRemoteWallet(
        [wallet],
        'customer',
        'GADDRESS',
        'stellar',
        'wallet',
      ),
    ).toBeUndefined();
    expect(
      matchingRemoteWallet(
        [wallet],
        'customer',
        'GADDRESS',
        'stellar_testnet',
        'other',
      ),
    ).toBeUndefined();
  });
  it('accepts customer-scoped rows without a parent FK but rejects conflicting IDs', () => {
    const scopedWallet = { ...wallet, customer_id: undefined };
    const match = (candidate: BlindPayBlockchainWallet) =>
      matchingRemoteWallet(
        [candidate],
        'customer',
        'GADDRESS',
        'stellar_testnet',
        'wallet',
      );
    expect(match(scopedWallet)).toBe(scopedWallet);
    expect(match({ ...scopedWallet, receiver_id: 'customer' })).toBeDefined();
    expect(match({ ...scopedWallet, receiver_id: 'other' })).toBeUndefined();
    expect(match({ ...wallet, receiver_id: 'other' })).toBeUndefined();
    expect(match({ ...scopedWallet, id: 'other' })).toBeUndefined();
    expect(match({ ...scopedWallet, address: 'GOTHER' })).toBeUndefined();
    expect(match({ ...scopedWallet, network: 'stellar' })).toBeUndefined();
    expect(match({ ...scopedWallet, id: '' })).toBeUndefined();
  });
  it('never completes a partially supplied declaration', () => {
    expect(explicitOwnDeclaration({})).toBeUndefined();
    expect(() =>
      explicitOwnDeclaration({
        ownerType: 'self_custody',
        payinPurpose: 'transfer_between_own_accounts',
      }),
    ).toThrow();
    expect(
      explicitOwnDeclaration({
        ownerType: 'self_custody',
        payinPurpose: 'transfer_between_own_accounts',
        payoutPurpose: 'investment_in_virtual_assets',
      }),
    ).toEqual({
      owner_type: 'self_custody',
      payin_purpose: 'transfer_between_own_accounts',
      payout_purpose: 'investment_in_virtual_assets',
    });
  });
});
