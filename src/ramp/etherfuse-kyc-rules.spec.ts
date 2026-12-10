import type { EtherfuseAccount } from '@prisma/client';
import {
  alpha3,
  etherfuseSituation,
  itemsToSend,
  normalizePersonName,
  normalizeRfc,
  satName,
  sendAddressProofWithDocument,
  splitName,
} from './etherfuse-kyc-rules';

const req = (type: string, status: string, requiresLaunch = false) => ({
  type,
  status,
  requiresLaunch,
});

function account(extra: Partial<EtherfuseAccount> = {}): EtherfuseAccount {
  return {
    id: 'efa_1',
    userId: 'u1',
    organizationId: 'org_1',
    status: 'pending',
    needsWork: false,
    requirements: null,
    rejectionReason: null,
    firstName: null,
    lastName: null,
    taxId: 'HEGL900101AB6',
    occupationCode: '15-1252',
    occupationLabel: 'Software Developers',
    addressProofUrl: 'https://arquivos/comprovante.pdf',
    addressProofType: 'utility_bill',
    documentType: null,
    documentFrontUrl: null,
    documentBackUrl: null,
    sent: null,
    bankAccountId: null,
    bankClabe: null,
    bankAccountReady: false,
    walletAccountId: null,
    walletAddress: null,
    walletAccountReady: false,
    launchTicketHash: null,
    launchTicketExpiresAt: null,
    submittedAt: new Date('2026-12-08T12:00:00Z'),
    approvedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  };
}

describe('itemsToSend', () => {
  it('logo depois da criação, sem a lista, vão os dados pessoais', () => {
    expect(itemsToSend({ status: 'notStarted', requirements: [] }, {})).toEqual(
      ['personalData'],
    );
    expect(
      itemsToSend(
        { status: 'notStarted', requirements: null },
        { personalData: '2026-12-08' },
      ),
    ).toEqual([]);
  });

  it('manda só o que a Etherfuse lista em aberto, ainda não mandado e sem a tela dela', () => {
    const kyc = {
      status: 'pending',
      requirements: [
        req('personalData', 'completed'),
        req('identityDocument', 'pending'),
        req('occupation', 'actionRequired'),
        req('proofOfAddress', 'pending'),
        req('selfie', 'pending', true),
        req('customerAgreement', 'pending', true),
        req('algoNovo', 'pending'),
      ],
    };

    expect(itemsToSend(kyc, { proofOfAddress: '2026-12-08' })).toEqual([
      'identityDocument',
      'occupation',
    ]);
  });

  it('o comprovante vai junto com o documento só se ainda estiver em aberto', () => {
    expect(sendAddressProofWithDocument([], {})).toBe(true);
    expect(
      sendAddressProofWithDocument([req('proofOfAddress', 'completed')], {}),
    ).toBe(false);
    expect(
      sendAddressProofWithDocument([req('proofOfAddress', 'pending')], {
        proofOfAddress: 'x',
      }),
    ).toBe(false);
  });
});

describe('etherfuseSituation', () => {
  it('sem cadastro: not_started, com tudo o que vai ser pedido', () => {
    expect(etherfuseSituation(null)).toMatchObject({
      country: 'MX',
      status: 'not_started',
      provider: 'etherfuse',
      missing: ['tax_id', 'occupation', 'address_proof', 'selfie'],
    });
  });

  it('aprovado', () => {
    expect(etherfuseSituation(account({ status: 'approved' }))).toMatchObject({
      status: 'approved',
      provider: 'etherfuse',
      submittedAt: '2026-12-08T12:00:00.000Z',
    });
  });

  it('falta a selfie na tela da Etherfuse: incomplete', () => {
    const situation = etherfuseSituation(
      account({
        requirements: [
          req('identityDocument', 'completed'),
          req('selfie', 'pending', true),
        ] as never,
      }),
    );
    expect(situation).toMatchObject({
      status: 'incomplete',
      missing: ['selfie'],
    });
  });

  it('tudo mandado e nada em aberto: em análise', () => {
    expect(
      etherfuseSituation(
        account({ requirements: [req('selfie', 'completed', true)] as never }),
      ).status,
    ).toBe('in_review');
  });

  it('a corrigir: rejected fix, com o RFC, o documento e a profissão', () => {
    const situation = etherfuseSituation(
      account({
        status: 'denied',
        needsWork: true,
        firstName: 'Ana',
        lastName: 'López',
        requirements: [
          req('personalData', 'actionRequired'),
          req('identityDocument', 'actionRequired'),
          req('occupation', 'actionRequired'),
        ] as never,
      }),
    );
    expect(situation).toMatchObject({
      status: 'rejected',
      canResubmit: true,
      rejection: {
        type: 'fix',
        fixes: [
          {
            item: 'taxId',
            reason: 'taxId',
            // O nome e o RFC enviados, para a pessoa conferir.
            sent: {
              firstName: 'Ana',
              lastName: 'López',
              taxId: 'HEGL900101AB6',
            },
          },
          { item: 'document', reason: 'resend', sides: 'both' },
          { item: 'occupation', reason: 'resend' },
        ],
      },
    });
  });

  it('pede trabalho sem dizer o quê: rejected redo', () => {
    expect(
      etherfuseSituation(account({ status: 'pending', needsWork: true }))
        .rejection,
    ).toEqual({ type: 'redo' });
  });

  it('pede trabalho com tudo satisfeito ou em revisão: em análise', () => {
    for (const status of ['pending', 'denied']) {
      expect(
        etherfuseSituation(
          account({
            status,
            needsWork: true,
            requirements: [
              req('personalData', 'satisfied'),
              req('selfie', 'satisfied', true),
              req('customerAgreement', 'awaitingReview', true),
            ] as never,
          }),
        ),
      ).toMatchObject({ status: 'in_review', canResubmit: false });
    }
  });

  it('pede trabalho com algo ainda em aberto: rejected redo', () => {
    expect(
      etherfuseSituation(
        account({
          status: 'pending',
          needsWork: true,
          requirements: [
            req('personalData', 'satisfied'),
            req('selfie', 'pending', true),
          ] as never,
        }),
      ).rejection,
    ).toEqual({ type: 'redo' });
  });

  it('recusado sem nada a corrigir: final', () => {
    expect(etherfuseSituation(account({ status: 'denied' }))).toMatchObject({
      status: 'rejected',
      rejection: { type: 'final', reason: 'blocked' },
    });
  });
});

describe('dados', () => {
  it('RFC de pessoa física, com espaços, hífens e minúsculas', () => {
    expect(normalizeRfc(' hegl-900101 ab6 ')).toBe('HEGL900101AB6');
    expect(normalizeRfc('ÑAÑO900101AB6')).toBe('ÑAÑO900101AB6');
    // Pessoa jurídica (3 letras) e formatos errados ficam de fora.
    expect(normalizeRfc('ABC900101AB6')).toBeNull();
    expect(normalizeRfc('HEGL9001AB6')).toBeNull();
  });

  it('nome em primeiro nome e sobrenomes', () => {
    expect(splitName('Carlos', 'Ramirez Lopez', 'x')).toEqual({
      firstName: 'Carlos',
      lastName: 'Ramirez Lopez',
    });
    expect(splitName(null, ' ', 'Carlos Ramirez Lopez')).toEqual({
      firstName: 'Carlos',
      lastName: 'Ramirez Lopez',
    });
  });

  it('nome no formato do SAT: maiúsculas, sem acento, com o Ñ', () => {
    expect(satName(' Ana  María ')).toBe('ANA MARIA');
    expect(satName('López Núñez')).toBe('LOPEZ NUÑEZ');
    expect(satName('Müller')).toBe('MULLER');
    // Ñ escrito em dois caracteres (N + til) também fica.
    expect(satName('Nun\u0303ez')).toBe('NUÑEZ');
    expect(satName(null)).toBe('');
  });

  it('nome corrigido: letras, espaço, apóstrofo, ponto e hífen', () => {
    expect(normalizePersonName('  ana   maría ')).toBe('ana maría');
    expect(normalizePersonName("O'Brien")).toBe("O'Brien");
    expect(normalizePersonName('José-Luis')).toBe('José-Luis');
    expect(normalizePersonName('Ma. Guadalupe')).toBe('Ma. Guadalupe');
    expect(normalizePersonName('')).toBeNull();
    expect(normalizePersonName('Ana2')).toBeNull();
    expect(normalizePersonName('-Ana')).toBeNull();
    expect(normalizePersonName('a'.repeat(101))).toBeNull();
  });

  it('país em três letras', () => {
    expect(alpha3('mx')).toBe('MEX');
    expect(alpha3('MEX')).toBe('MEX');
  });
});
