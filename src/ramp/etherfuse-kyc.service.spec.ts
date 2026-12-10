import { generateKeyPairSync } from 'crypto';
import axios from 'axios';
import { EtherfuseApiError } from '../etherfuse-api/etherfuse-api.errors';
import { EtherfuseKycService } from './etherfuse-kyc.service';

const CLABE = '646180157000000004';

const BASE = {
  id: 'r_mx',
  userId: 'u1',
  country: 'MX',
  kycStatus: 'APPROVED',
  name: 'CARLOS RAMIREZ LOPEZ',
  blindpayReceiverId: 'bp_r1',
  bankAccounts: [{ id: 'ba1', details: { spei_clabe: CLABE } }],
  blockchainWallets: [{ id: 'w1', address: 'GWALLET' }],
};

const CUSTOMER = {
  first_name: 'CARLOS',
  last_name: 'RAMIREZ LOPEZ',
  legal_name: null,
  tax_id: 'HEGL900101MDFRNT00',
  email: 'outro@example.invalid',
  date_of_birth: '1990-01-01T00:00:00.000Z',
  address_line_1: 'Av. Reforma 1',
  address_line_2: null,
  city: 'Ciudad de México',
  state_province_region: 'CDMX',
  postal_code: '06600',
  country: 'MX',
  id_doc_type: 'ID_CARD',
  id_doc_front_file: 'https://arquivos/frente',
  id_doc_back_file: 'https://arquivos/verso',
};

const SUBMIT = {
  taxId: 'hegl900101ab6',
  occupationCode: '15-1252',
  addressProof: {
    url: 'https://arquivos/comprovante',
    type: 'UTILITY_BILL' as const,
  },
};

const req = (type: string, status: string, requiresLaunch = false) => ({
  type,
  status,
  requiresLaunch,
});

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const CONFIG: Record<string, string> = {
  ETHERFUSE_LAUNCH_PRIVATE_KEY: PEM,
  ETHERFUSE_LAUNCH_KEY_ID: 'pigfi-1',
  ETHERFUSE_LAUNCH_ISSUER: 'https://api.pigfi.test',
  PUBLIC_API_URL: 'https://api.pigfi.test/',
};

function emptyAccount(data: Record<string, unknown>) {
  return {
    id: 'efa_1',
    status: 'notStarted',
    needsWork: false,
    requirements: null,
    rejectionReason: null,
    firstName: null,
    lastName: null,
    taxId: null,
    occupationCode: null,
    occupationLabel: null,
    addressProofUrl: null,
    addressProofType: null,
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
    submittedAt: null,
    approvedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...data,
  };
}

function createService(
  options: {
    base?: unknown;
    account?: Record<string, unknown>;
    /** Rotas do México pela Etherfuse; por padrão, restritas com a conta na lista. */
    routes?: { availability: string; allowedUserIds: string[] }[];
  } = {},
) {
  let row: Record<string, any> | null = options.account
    ? emptyAccount({
        userId: 'u1',
        organizationId: 'org_1',
        ...options.account,
      })
    : null;
  const matches = (where: Record<string, unknown>) =>
    row !== null &&
    Object.entries(where).every(([key, value]) => row?.[key] === value);

  const prisma = {
    blindPayReceiver: {
      findUnique: jest
        .fn()
        .mockResolvedValue(options.base === undefined ? BASE : options.base),
    },
    rampRouteConfig: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          options.routes ?? [
            { availability: 'RESTRICTED', allowedUserIds: ['u1'] },
          ],
        ),
    },
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ email: 'pessoa@example.invalid' }),
    },
    etherfuseAccount: {
      findUnique: jest.fn(async ({ where }) => (matches(where) ? row : null)),
      create: jest.fn(async ({ data }) => (row = emptyAccount(data))),
      update: jest.fn(async ({ data }) => (row = { ...row, ...data })),
      updateMany: jest.fn(async ({ where, data }) => {
        if (!matches(where)) return { count: 0 };
        row = { ...row, ...data };
        return { count: 1 };
      }),
    },
  };
  const api = {
    baseUrl: 'https://api.sand.etherfuse.com',
    isSandbox: true,
    createOrganization: jest.fn(),
    getKyc: jest.fn(),
    submitVerification: jest.fn(),
    uploadDocuments: jest.fn(),
    submitOccupation: jest.fn(),
    listOccupations: jest
      .fn()
      .mockResolvedValue([{ code: '15-1252', label: 'Software Developers' }]),
    registerPaymentAccount: jest.fn(async (_org: string, body: any) => ({
      id: body.kind === 'wallet' ? 'ef_wallet' : 'ef_bank',
      kind: body.kind,
      status: 'ready',
      label: body.label,
      rails: {},
    })),
    getPaymentAccount: jest.fn(),
  };
  const blindpay = {
    getReceiver: jest.fn().mockResolvedValue(CUSTOMER),
    presignFile: jest.fn(async (url: string) => ({
      file_url: `${url}?assinado`,
      expires_at: 'x',
    })),
  };
  const cfg = { get: jest.fn((key: string) => CONFIG[key]) };
  const service = new EtherfuseKycService(
    prisma as any,
    api as any,
    blindpay as any,
    cfg as any,
  );
  return { service, prisma, api, blindpay, row: () => row };
}

beforeEach(() => {
  jest.spyOn(axios, 'get').mockResolvedValue({
    data: new ArrayBuffer(4),
    headers: { 'content-type': 'image/jpeg' },
  });
});

afterEach(() => jest.restoreAllMocks());

describe('EtherfuseKycService', () => {
  describe('envio', () => {
    it('sem o cadastro do México aprovado: 403, sem criar nada', async () => {
      const { service, prisma } = createService({
        base: { ...BASE, kycStatus: 'PENDING' },
      });

      await expect(service.submit('u1', SUBMIT)).rejects.toMatchObject({
        response: { code: 'RAMP_KYC_REQUIRED' },
      });
      expect(prisma.etherfuseAccount.create).not.toHaveBeenCalled();
    });

    it.each([
      ['desligadas', [{ availability: 'DISABLED', allowedUserIds: [] }]],
      [
        'restritas sem a conta',
        [{ availability: 'RESTRICTED', allowedUserIds: ['outra'] }],
      ],
      ['sem configuração', []],
    ])(
      'rotas do México pela Etherfuse %s: cadastro novo recusado, sem criar nada',
      async (_label, routes) => {
        const { service, prisma, api } = createService({ routes });

        await expect(service.submit('u1', SUBMIT)).rejects.toMatchObject({
          response: { code: 'RAMP_ROUTE_UNAVAILABLE' },
        });
        expect(prisma.etherfuseAccount.create).not.toHaveBeenCalled();
        expect(api.createOrganization).not.toHaveBeenCalled();
      },
    );

    it('rotas desligadas depois: o cadastro já começado segue', async () => {
      const { service, prisma } = createService({
        account: { status: 'notStarted' },
        routes: [{ availability: 'DISABLED', allowedUserIds: [] }],
      });

      await service.submit('u1', SUBMIT);

      expect(prisma.rampRouteConfig.findMany).not.toHaveBeenCalled();
      expect(prisma.etherfuseAccount.update).toHaveBeenCalled();
    });

    it('confere RFC, profissão e comprovante, com o campo de cada erro', async () => {
      const { service, prisma } = createService();

      await expect(
        service.submit('u1', { taxId: 'ABC', occupationCode: '99-9999' }),
      ).rejects.toMatchObject({
        response: {
          code: 'VALIDATION_ERROR',
          fields: {
            taxId: 'RFC inválido.',
            occupationCode: 'Profissão fora da lista.',
            addressProof: 'Envie o comprovante de endereço.',
          },
        },
      });
      expect(prisma.etherfuseAccount.create).not.toHaveBeenCalled();
    });

    it('primeiro envio: cria o cliente e manda os dados pessoais do cadastro do México', async () => {
      const { service, api, row } = createService();
      api.getKyc
        .mockResolvedValueOnce({ organizationId: 'x', status: 'notStarted' })
        .mockResolvedValue({
          organizationId: 'x',
          status: 'pending',
          requirements: [
            req('personalData', 'completed'),
            req('selfie', 'pending', true),
          ],
        });

      const situation = await service.submit('u1', SUBMIT);

      const orgId = row()?.organizationId;
      expect(orgId).toMatch(/^[0-9a-f-]{36}$/);
      expect(api.createOrganization).toHaveBeenCalledWith({
        id: orgId,
        accountType: 'personal',
        displayName: 'CARLOS RAMIREZ LOPEZ',
        userInfo: {
          displayName: 'CARLOS RAMIREZ LOPEZ',
          email: 'pessoa@example.invalid',
        },
      });
      expect(api.submitVerification).toHaveBeenCalledWith(orgId, {
        firstName: 'CARLOS',
        lastName: 'RAMIREZ LOPEZ',
        dateOfBirth: '1990-01-01',
        taxId: 'HEGL900101AB6',
        country: 'MEX',
        address: {
          street: 'Av. Reforma 1',
          city: 'Ciudad de México',
          country: 'MEX',
          region: 'CDMX',
          postalCode: '06600',
        },
        additionalInfo: { curp: 'HEGL900101MDFRNT00' },
      });
      // A carteira vai logo; a CLABE só depois da aprovação.
      expect(api.registerPaymentAccount).toHaveBeenCalledTimes(1);
      expect(row()).toMatchObject({
        // O nome da BlindPay fica guardado, para a pessoa conferir.
        firstName: 'CARLOS',
        lastName: 'RAMIREZ LOPEZ',
        taxId: 'HEGL900101AB6',
        occupationLabel: 'Software Developers',
        walletAccountId: 'ef_wallet',
        walletAddress: 'GWALLET',
        status: 'pending',
      });
      expect(situation).toMatchObject({
        status: 'incomplete',
        provider: 'etherfuse',
        missing: ['selfie'],
      });
    });

    it('cada etapa que abre vai na mesma vez: documento com comprovante, depois profissão', async () => {
      const { service, api } = createService({
        account: {
          taxId: 'HEGL900101AB6',
          occupationCode: '15-1252',
          occupationLabel: 'Software Developers',
          addressProofUrl: 'https://arquivos/comprovante',
          addressProofType: 'UTILITY_BILL',
          sent: { organization: 'x', personalData: 'x' },
        },
      });
      api.getKyc
        .mockResolvedValueOnce({
          status: 'pending',
          requirements: [
            req('identityDocument', 'pending'),
            req('proofOfAddress', 'pending'),
          ],
        })
        .mockResolvedValueOnce({
          status: 'pending',
          requirements: [
            req('identityDocument', 'completed'),
            req('proofOfAddress', 'completed'),
            req('occupation', 'pending'),
          ],
        })
        .mockResolvedValue({ status: 'pending', requirements: [] });

      await service.getSituation('u1');

      expect(api.createOrganization).not.toHaveBeenCalled();
      expect(api.uploadDocuments).toHaveBeenCalledTimes(1);
      const upload = api.uploadDocuments.mock.calls[0][1];
      expect(upload).toMatchObject({
        idType: 'ID_CARD',
        idFront: { filename: 'id-front.jpg' },
        idBack: { filename: 'id-back.jpg' },
        proofOfAddress: { filename: 'proof-of-address.jpg' },
        proofOfAddressType: 'UTILITY_BILL',
      });
      expect(api.submitOccupation).toHaveBeenCalledWith(expect.any(String), {
        code: '15-1252',
        jobTitle: 'Software Developers',
      });
      expect(api.getKyc).toHaveBeenCalledTimes(3);
    });

    it('nome com acento: vai no formato do SAT e fica como a pessoa escreveu', async () => {
      const { service, api, blindpay, row } = createService();
      blindpay.getReceiver.mockResolvedValue({
        ...CUSTOMER,
        first_name: 'Ana María',
        last_name: 'López Núñez',
      });
      api.getKyc.mockResolvedValue({ status: 'notStarted' });

      await service.submit('u1', SUBMIT);

      expect(api.submitVerification).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          firstName: 'ANA MARIA',
          lastName: 'LOPEZ NUÑEZ',
        }),
      );
      expect(row()).toMatchObject({
        firstName: 'Ana María',
        lastName: 'López Núñez',
      });
    });

    it('reenvio com o nome corrigido: vai só para a Etherfuse', async () => {
      const { service, api, blindpay, row } = createService({
        account: {
          status: 'denied',
          needsWork: true,
          firstName: 'Ana',
          lastName: 'López',
          taxId: 'LOGA950314K82',
          occupationCode: '15-1252',
          occupationLabel: 'Software Developers',
          addressProofUrl: 'https://arquivos/comprovante',
          addressProofType: 'UTILITY_BILL',
          sent: { organization: 'x', personalData: 'x' },
        },
      });
      api.getKyc
        .mockResolvedValueOnce({
          status: 'denied',
          requirements: [req('personalData', 'actionRequired')],
        })
        .mockResolvedValue({
          status: 'pending',
          requirements: [req('personalData', 'awaitingReview')],
        });

      await service.submit('u1', {
        firstName: ' Ana ',
        lastName: 'López  González',
      });

      expect(api.submitVerification).toHaveBeenCalledTimes(1);
      expect(api.submitVerification).toHaveBeenCalledWith(
        'org_1',
        expect.objectContaining({
          firstName: 'ANA',
          lastName: 'LOPEZ GONZALEZ',
          taxId: 'LOGA950314K82',
        }),
      );
      expect(row()).toMatchObject({
        firstName: 'Ana',
        lastName: 'López González',
      });
      // O cadastro da BlindPay não muda: só é lido.
      expect(Object.keys(blindpay)).toEqual(['getReceiver', 'presignFile']);
    });

    it('nome só no reenvio, e com letras', async () => {
      const first = createService();
      await expect(
        first.service.submit('u1', {
          ...SUBMIT,
          firstName: 'Ana',
          lastName: 'López',
        }),
      ).rejects.toMatchObject({
        response: { fields: { firstName: 'O nome só se corrige no reenvio.' } },
      });
      expect(first.api.createOrganization).not.toHaveBeenCalled();

      const resend = createService({
        account: {
          taxId: 'LOGA950314K82',
          occupationCode: '15-1252',
          addressProofUrl: 'https://arquivos/comprovante',
          sent: { organization: 'x', personalData: 'x' },
        },
      });
      await expect(
        resend.service.submit('u1', { firstName: 'Ana2', lastName: '' }),
      ).rejects.toMatchObject({
        response: {
          code: 'VALIDATION_ERROR',
          fields: {
            firstName: 'Nome inválido.',
            lastName: 'Sobrenomes inválidos.',
          },
        },
      });
      expect(resend.api.submitVerification).not.toHaveBeenCalled();
    });

    it('a Etherfuse recusa o envio: 400, sem expor o texto dela', async () => {
      const { service, api } = createService();
      api.createOrganization.mockRejectedValue(
        new EtherfuseApiError(400, 'validation-error', 'displayName invalid'),
      );

      await expect(service.submit('u1', SUBMIT)).rejects.toMatchObject({
        response: { code: 'RAMP_PROVIDER_REJECTED' },
      });
    });

    it('a Etherfuse fora do ar: guarda os dados e responde a situação', async () => {
      const { service, api, row } = createService();
      api.createOrganization.mockRejectedValue(
        new EtherfuseApiError(503, 'unknown', 'x'),
      );

      await expect(service.submit('u1', SUBMIT)).resolves.toMatchObject({
        provider: 'etherfuse',
      });
      expect(row()?.taxId).toBe('HEGL900101AB6');
    });

    it('cliente já criado (resposta perdida): segue', async () => {
      const { service, api } = createService();
      api.createOrganization.mockRejectedValue(
        new EtherfuseApiError(409, 'conflict', 'x'),
      );
      api.getKyc.mockResolvedValue({ status: 'notStarted' });

      await service.submit('u1', SUBMIT);

      expect(api.submitVerification).toHaveBeenCalled();
    });
  });

  describe('contas', () => {
    it('aprovado: registra a CLABE; sem o titular, manda o do cadastro', async () => {
      const { service, api, row } = createService({
        account: {
          firstName: 'Carlos',
          lastName: 'Ramírez López',
          taxId: 'HEGL900101AB6',
          sent: { organization: 'x' },
          walletAccountId: 'ef_wallet',
          walletAddress: 'GWALLET',
          walletAccountReady: true,
        },
      });
      api.getKyc.mockResolvedValue({ status: 'approved', requirements: [] });
      api.registerPaymentAccount
        .mockRejectedValueOnce(
          new EtherfuseApiError(422, 'registration-info-required', 'x', {
            missing: ['taxId'],
          }),
        )
        .mockResolvedValueOnce({
          id: 'ef_bank',
          kind: 'bank',
          status: 'ready',
          label: 'CLABE',
          rails: {},
        });

      const ready = await service.readyAccount('u1');

      expect(api.registerPaymentAccount).toHaveBeenLastCalledWith('org_1', {
        kind: 'bank',
        label: 'CLABE',
        accountDetails: { kind: 'clabe', clabe: CLABE },
        country: 'MX',
        currency: 'MXN',
        registrationInfo: {
          accountHolderName: 'CARLOS RAMIREZ LOPEZ',
          taxId: 'HEGL900101AB6',
        },
      });
      expect(ready).toMatchObject({
        bankAccountId: 'ef_bank',
        bankClabe: CLABE,
        bankAccountReady: true,
      });
      expect(row()?.approvedAt).toBeInstanceOf(Date);
    });

    it('cadastro que não fica pronto: 403 para depósito e saque', async () => {
      const { service, api } = createService({
        account: { sent: { organization: 'x' } },
      });
      api.getKyc.mockResolvedValue({ status: 'pending', requirements: [] });

      await expect(service.readyAccount('u1')).rejects.toMatchObject({
        response: { code: 'RAMP_KYC_REQUIRED' },
      });
    });

    it('carteira registrada sem o aviso de pronta: relê e libera', async () => {
      const { service, api } = createService({
        account: {
          status: 'approved',
          taxId: 'HEGL900101AB6',
          sent: { organization: 'x' },
          walletAccountId: 'ef_wallet',
          walletAddress: 'GWALLET',
          walletAccountReady: false,
          bankAccountId: 'ef_bank',
          bankClabe: CLABE,
          bankAccountReady: true,
        },
      });
      api.getKyc.mockResolvedValue({ status: 'approved', requirements: [] });
      api.getPaymentAccount.mockResolvedValue({
        id: 'ef_wallet',
        kind: 'wallet',
        status: 'ready',
        rails: {
          stellar: { source: { status: 'ready' }, destination: null },
        },
      });

      const ready = await service.readyAccount('u1');

      expect(api.getPaymentAccount).toHaveBeenCalledWith('org_1', 'ef_wallet');
      expect(api.registerPaymentAccount).not.toHaveBeenCalled();
      expect(ready.walletAccountReady).toBe(true);
    });

    it('aviso de conta marca a CLABE como pronta', async () => {
      const { service, row } = createService({
        account: { bankAccountId: 'ef_bank', bankAccountReady: false },
      });

      await service.onPaymentAccountUpdated('org_1', {
        id: 'ef_bank',
        status: 'ready',
        rails: { spei: { source: { status: 'ready' }, destination: null } },
      } as any);

      expect(row()?.bankAccountReady).toBe(true);
    });
  });

  describe('selfie', () => {
    it('sem o cadastro enviado não há endereço', async () => {
      const { service } = createService();

      await expect(service.verificationLink('u1')).rejects.toMatchObject({
        response: { code: 'RAMP_KYC_NOT_SUBMITTED' },
      });
    });

    it('endereço de uso único: guarda só o resumo do código', async () => {
      const { service, row } = createService({
        account: { sent: { organization: 'x' } },
      });

      const link = await service.verificationLink('u1');

      const ticket = link.url.split('/').pop() as string;
      expect(link.url).toBe(
        `https://api.pigfi.test/ramp/etherfuse/launch/${ticket}`,
      );
      expect(row()?.launchTicketHash).toMatch(/^[0-9a-f]{64}$/);
      expect(row()?.launchTicketHash).not.toContain(ticket);
      expect(
        new Date(link.expiresAt).getTime() - Date.now(),
      ).toBeLessThanOrEqual(2 * 60_000);
    });

    it('a página abre a tela da Etherfuse em espanhol uma vez só', async () => {
      const { service } = createService({
        account: { sent: { organization: 'x' } },
      });
      const ticket = (await service.verificationLink('u1')).url
        .split('/')
        .pop() as string;

      const page = await service.launchPage(ticket);

      expect(page).toContain(
        'action="https://sandbox.etherfuse.com/auth/launch"',
      );
      expect(page).toContain('name="target" value="/idv?lang=es"');
      expect(page).toContain(
        'value="urn:ietf:params:oauth:grant-type:jwt-bearer"',
      );
      await expect(service.launchPage(ticket)).resolves.toBeNull();
    });

    it('código vencido ou fora do formato: nada', async () => {
      const { service, prisma } = createService({
        account: { sent: { organization: 'x' } },
      });
      const ticket = (await service.verificationLink('u1')).url
        .split('/')
        .pop() as string;
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 60_000);

      await expect(service.launchPage(ticket)).resolves.toBeNull();
      await expect(service.launchPage('<script>')).resolves.toBeNull();
      expect(prisma.etherfuseAccount.updateMany).not.toHaveBeenCalled();
    });

    it('chave pública no formato que a Etherfuse lê', () => {
      const { service } = createService();
      expect(service.jwks().keys[0]).toMatchObject({
        kid: 'pigfi-1',
        alg: 'RS256',
      });
    });
  });
});
