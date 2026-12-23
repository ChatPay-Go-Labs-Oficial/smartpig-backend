import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BlindPayKycStatus } from '@prisma/client';
import { isReminderTime, RampKycService } from './kyc.service';
import { BlindPayService } from '../blindpay/blindpay.service';
import { BlindPayUpstreamError } from '../blindpay/blindpay.errors';
import { PrismaService } from '../infra/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

const mockNotifications = { notify: jest.fn().mockResolvedValue(undefined) };

const mockBlindPay = {
  getReceiver: jest.fn(),
  analyzeFile: jest.fn(),
  presignFile: jest.fn(),
  getRfi: jest.fn(),
  submitRfi: jest.fn(),
  createReceiver: jest.fn(),
  createBankAccount: jest.fn(),
  createBlockchainWallet: jest.fn(),
};

const mockPrisma = {
  blindPayReceiver: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
  },
  blindPayBankAccount: { update: jest.fn() },
  blindPayBlockchainWallet: { update: jest.fn() },
  blindPayKycAttempt: { create: jest.fn() },
  user: { update: jest.fn() },
  // A transação só encadeia chamadas do mesmo mock — o callback recebe o
  // próprio objeto, então as asserções valem para dentro e fora dela.
  $transaction: jest.fn(),
};

mockPrisma.$transaction.mockImplementation(
  (cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma),
);

const REJECTED_RECEIVER = {
  id: 'loc_1',
  userId: 'user_1',
  blindpayReceiverId: 're_old',
  country: 'BR',
  name: 'Maria Silva',
  taxId: '12345678900',
  tosId: 'to_abc',
  kycStatus: BlindPayKycStatus.REJECTED,
  rejectionReason: 'Corners cut off',
  kycWarnings: [{ message: 'Corners cut off' }],
  bankAccounts: [{ id: 'ba_1', pixKey: 'maria@pix.com' }],
  blockchainWallets: [{ id: 'bw_1', address: 'GABC' }],
};

const RESUBMIT_DTO = {
  userId: 'user_1',
  email: 'maria@example.com',
  firstName: 'Maria',
  lastName: 'Silva',
  taxId: '12345678900',
  // Aceite novo: o do cadastro recusado (`to_abc`) não pode ser reaproveitado.
  tosId: 'to_new',
  nationality: 'BR' as const,
  idDocNumber: 'BR-TEST-DOC',
  sourceOfFundsDocType: 'salary' as const,
  sourceOfWealth: 'salary_or_wages' as const,
  occupation: 'Employee',
  estimatedAnnualRevenue: '0_99999' as const,
  accountPurpose: 'investment_purposes' as const,
  expectedMonthlyVolume: 'under_1k' as const,
  proofOfAddressDocType: 'UTILITY_BILL' as const,
  proofOfAddressDocFile: 'https://files.example.com/proof.pdf',
};

describe('RampKycService', () => {
  let service: RampKycService;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Sem país, a busca do cadastro olha os países da conta.
    mockPrisma.blindPayReceiver.findMany.mockResolvedValue([]);
    mockPrisma.blindPayReceiver.update.mockResolvedValue({
      kycUpdatedAt: new Date('2026-08-04T12:00:00Z'),
      updatedAt: new Date('2026-08-04T12:00:00Z'),
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RampKycService,
        { provide: BlindPayService, useValue: mockBlindPay },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ConfigService, useValue: { get: () => 'testnet' } },
        { provide: NotificationsService, useValue: mockNotifications },
      ],
    }).compile();

    service = module.get<RampKycService>(RampKycService);
  });

  describe('getKycStatus', () => {
    it('notifica KYC_REJECTED quando o poll vê a recusa pela primeira vez', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
        kycStatus: BlindPayKycStatus.VERIFYING,
      });
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'rejected' });

      await service.getKycStatus('user_1');

      expect(mockNotifications.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user_1',
          type: 'KYC_REJECTED',
          dedupeKey: 'kyc:re_1:REJECTED',
        }),
      );
    });

    it('marks the user as onboarded only once BlindPay approves', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
      });
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'approved' });

      const result = await service.getKycStatus('user_1');

      expect(result.kycStatus).toBe(BlindPayKycStatus.APPROVED);
      expect(result.canResubmit).toBe(false);
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user_1' },
        data: { isOnboarded: true },
      });
    });

    it('pending_review da BlindPay conta como em análise', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
        kycStatus: BlindPayKycStatus.VERIFYING,
      });
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'pending_review',
      });

      const result = await service.getKycStatus('user_1');

      expect(result.kycStatus).toBe(BlindPayKycStatus.VERIFYING);
      expect(mockNotifications.notify).not.toHaveBeenCalled();
    });

    it('com país, consulta o cadastro daquele país', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_mx',
        userId: 'user_1',
        blindpayReceiverId: 're_mx',
        country: 'MX',
        kycStatus: BlindPayKycStatus.VERIFYING,
      });
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'verifying' });

      await service.getKycStatus('user_1', 'mx');

      expect(mockPrisma.blindPayReceiver.findUnique).toHaveBeenCalledWith({
        where: { userId_country: { userId: 'user_1', country: 'MX' } },
      });
      expect(mockPrisma.blindPayReceiver.findMany).not.toHaveBeenCalled();
      expect(mockBlindPay.getReceiver).toHaveBeenCalledWith('re_mx');
    });

    it('does not touch isOnboarded while KYC is still verifying', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
      });
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'verifying' });

      await service.getKycStatus('user_1');

      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('flattens kyc_warnings into a rejection reason and allows resubmission', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
      });
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'rejected',
        kyc_warnings: [{ message: 'some edges or corners were cut off' }],
      });

      const result = await service.getKycStatus('user_1');

      expect(result.kycStatus).toBe(BlindPayKycStatus.REJECTED);
      expect(result.rejectionReason).toBe('some edges or corners were cut off');
      expect(result.canResubmit).toBe(true);
      expect(mockBlindPay.getRfi).not.toHaveBeenCalled();
    });

    it('fetches the open RFI when compliance has requested information', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
      });
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'compliance_request',
      });
      mockBlindPay.getRfi.mockResolvedValue({ id: 'rfi_1', status: 'pending' });

      const result = await service.getKycStatus('user_1');

      expect(result.rfi).toEqual({ id: 'rfi_1', status: 'pending' });
    });

    it('falls back to VERIFYING on an unknown status instead of guessing', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
      });
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'something_new',
      });

      const result = await service.getKycStatus('user_1');

      expect(result.kycStatus).toBe(BlindPayKycStatus.VERIFYING);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('throws when the user has no receiver', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(null);

      await expect(service.getKycStatus('user_1')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('resubmitReceiver', () => {
    it('refuses to resubmit while the KYC has not been rejected', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        ...REJECTED_RECEIVER,
        kycStatus: BlindPayKycStatus.VERIFYING,
      });

      await expect(service.resubmitReceiver(RESUBMIT_DTO)).rejects.toThrow(
        BadRequestException,
      );
      expect(mockBlindPay.createReceiver).not.toHaveBeenCalled();
    });

    it('creates a new customer and re-registers the Pix account and wallet against it', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(
        REJECTED_RECEIVER,
      );
      mockBlindPay.createReceiver.mockResolvedValue({ id: 're_new' });
      mockBlindPay.createBankAccount.mockResolvedValue({ id: 'bp_ba_new' });
      mockBlindPay.createBlockchainWallet.mockResolvedValue({
        id: 'bp_bw_new',
      });

      await service.resubmitReceiver(RESUBMIT_DTO);

      // A conta e a wallet ficam presas ao customer antigo, então precisam ser
      // recriadas contra o novo — reaproveitando os dados já salvos.
      expect(mockBlindPay.createBankAccount).toHaveBeenCalledWith('re_new', {
        type: 'pix',
        name: 'Maria Silva',
        pix_key: 'maria@pix.com',
      });
      expect(mockBlindPay.createBlockchainWallet).toHaveBeenCalledWith(
        're_new',
        expect.objectContaining({
          address: 'GABC',
          network: 'stellar_testnet',
        }),
      );
      expect(mockPrisma.blindPayBankAccount.update).toHaveBeenCalledWith({
        where: { id: 'ba_1' },
        data: { blindpayBankAccountId: 'bp_ba_new' },
      });
      expect(mockPrisma.blindPayBlockchainWallet.update).toHaveBeenCalledWith({
        where: { id: 'bw_1' },
        data: { blindpayWalletId: 'bp_bw_new' },
      });
    });

    it('archives the rejected customer and points the row at the new one', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(
        REJECTED_RECEIVER,
      );
      mockBlindPay.createReceiver.mockResolvedValue({ id: 're_new' });
      mockBlindPay.createBankAccount.mockResolvedValue({ id: 'bp_ba_new' });
      mockBlindPay.createBlockchainWallet.mockResolvedValue({
        id: 'bp_bw_new',
      });

      await service.resubmitReceiver(RESUBMIT_DTO);

      expect(mockPrisma.blindPayKycAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          receiverId: 'loc_1',
          blindpayReceiverId: 're_old',
          kycStatus: BlindPayKycStatus.REJECTED,
          rejectionReason: 'Corners cut off',
        }),
      });
      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith({
        where: { id: 'loc_1' },
        data: expect.objectContaining({
          blindpayReceiverId: 're_new',
          kycStatus: BlindPayKycStatus.VERIFYING,
          rejectionReason: null,
          // A resposta a um pedido do cadastro anterior não vale para o novo.
          rfiAnsweredAt: null,
        }),
      });
    });

    it('com país, refaz o cadastro daquele país', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        ...REJECTED_RECEIVER,
        kycStatus: BlindPayKycStatus.VERIFYING,
      });

      await expect(
        service.resubmitReceiver({ ...RESUBMIT_DTO, country: 'BR' }),
      ).rejects.toThrow(BadRequestException);
      expect(mockPrisma.blindPayReceiver.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId_country: { userId: 'user_1', country: 'BR' } },
        }),
      );
    });

    // Um `tos_id` "can only ever be linked to one customer", e o reenvio cria
    // um customer novo — o aceite do cadastro recusado já está queimado.
    it('refuses to resubmit without a fresh ToS acceptance', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(
        REJECTED_RECEIVER,
      );

      await expect(
        service.resubmitReceiver({ ...RESUBMIT_DTO, tosId: undefined }),
      ).rejects.toMatchObject({ response: { code: 'TOS_REQUIRED' } });
      expect(mockBlindPay.createReceiver).not.toHaveBeenCalled();
    });

    it('never falls back to the ToS bound to the rejected customer', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(
        REJECTED_RECEIVER,
      );
      mockBlindPay.createReceiver.mockResolvedValue({ id: 're_new' });
      mockBlindPay.createBankAccount.mockResolvedValue({ id: 'bp_ba_new' });
      mockBlindPay.createBlockchainWallet.mockResolvedValue({
        id: 'bp_bw_new',
      });

      await service.resubmitReceiver({ ...RESUBMIT_DTO, tosId: 'to_new' });

      expect(mockBlindPay.createReceiver).toHaveBeenCalledWith(
        expect.objectContaining({ tos_id: 'to_new' }),
      );
      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith({
        where: { id: 'loc_1' },
        data: expect.objectContaining({ tosId: 'to_new' }),
      });
    });
  });

  describe('submitRfi', () => {
    beforeEach(() => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
      });
    });

    const RFI = {
      id: 'rfi_1',
      status: 'pending',
      request: [
        {
          title: 'Business',
          description: 'desc',
          fields: [{ key: 'activity', label: 'Atividade', required: true }],
        },
      ],
    };

    it('sends the validated body and returns the customer to verifying', async () => {
      mockBlindPay.getRfi.mockResolvedValue(RFI);
      mockBlindPay.submitRfi.mockResolvedValue({ success: true });

      const result = await service.submitRfi('user_1', {
        activity: 'Fintech',
      });

      expect(result).toEqual({ success: true });
      expect(mockBlindPay.submitRfi).toHaveBeenCalledWith('re_1', {
        activity: 'Fintech',
      });
      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith({
        where: { id: 'loc_1' },
        data: expect.objectContaining({
          kycStatus: BlindPayKycStatus.VERIFYING,
          // Guardada para o "em análise de novo" da situação neutra.
          rfiAnsweredAt: expect.any(Date),
        }),
      });
    });

    it('rejects locally with per-field errors instead of burning the single submission', async () => {
      mockBlindPay.getRfi.mockResolvedValue(RFI);

      await expect(service.submitRfi('user_1', {})).rejects.toMatchObject({
        response: {
          code: 'RFI_INVALID',
          fields: { activity: expect.any(String) },
        },
      });
      expect(mockBlindPay.submitRfi).not.toHaveBeenCalled();
    });

    it('refuses to answer an RFI that is no longer pending', async () => {
      mockBlindPay.getRfi.mockResolvedValue({ ...RFI, status: 'submitted' });

      await expect(
        service.submitRfi('user_1', { activity: 'Fintech' }),
      ).rejects.toThrow(BadRequestException);
      expect(mockBlindPay.submitRfi).not.toHaveBeenCalled();
    });

    it('throws when there is no open RFI', async () => {
      mockBlindPay.getRfi.mockResolvedValue(null);

      await expect(service.submitRfi('user_1', {})).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('applyWebhookStatus', () => {
    it('persists the status for the receiver matching the BlindPay customer id', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
      });
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'approved' });

      await service.applyWebhookStatus('re_1');

      expect(mockPrisma.blindPayReceiver.findUnique).toHaveBeenCalledWith({
        where: { blindpayReceiverId: 're_1' },
      });
      expect(mockBlindPay.getReceiver).toHaveBeenCalledWith('re_1');

      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user_1' },
        data: { isOnboarded: true },
      });
    });

    it('notifica KYC_APPROVED na transição, depois de gravar', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
        kycStatus: BlindPayKycStatus.VERIFYING,
      });
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'approved' });

      await service.applyWebhookStatus('re_1');

      expect(mockNotifications.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user_1',
          type: 'KYC_APPROVED',
          dedupeKey: 'kyc:re_1:APPROVED',
        }),
      );
      const persistedAt = mockPrisma.$transaction.mock.invocationCallOrder[0];
      const notifiedAt = mockNotifications.notify.mock.invocationCallOrder[0];
      expect(notifiedAt).toBeGreaterThan(persistedAt);
    });

    it('não notifica quando o status já era APPROVED', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
        kycStatus: BlindPayKycStatus.APPROVED,
      });
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'approved' });

      await service.applyWebhookStatus('re_1');

      expect(mockNotifications.notify).not.toHaveBeenCalled();
    });

    it('não notifica status intermediário', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
        kycStatus: BlindPayKycStatus.VERIFYING,
      });

      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'pending_review',
      });

      await service.applyWebhookStatus('re_1');

      expect(mockNotifications.notify).not.toHaveBeenCalled();
    });

    it('vale a situação lida na BlindPay, não a do aviso: entrega antiga não volta atrás', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
        kycStatus: BlindPayKycStatus.APPROVED,
      });
      // Um "verifying" antigo chega depois da aprovação; a BlindPay segue
      // dizendo "approved".
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'approved' });

      await service.applyWebhookStatus('re_1');

      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            kycStatus: BlindPayKycStatus.APPROVED,
          }),
        }),
      );
      expect(mockNotifications.notify).not.toHaveBeenCalled();
    });

    it('sem conseguir ler na BlindPay, o erro sobe e nada é gravado', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
        kycStatus: BlindPayKycStatus.VERIFYING,
      });
      mockBlindPay.getReceiver.mockRejectedValue(new Error('timeout'));

      // O aviso não fica como processado e a BlindPay entrega de novo.
      await expect(service.applyWebhookStatus('re_1')).rejects.toThrow(
        'timeout',
      );
      expect(mockPrisma.blindPayReceiver.update).not.toHaveBeenCalled();
      expect(mockNotifications.notify).not.toHaveBeenCalled();
    });

    it('cliente que não existe mais na BlindPay: nada muda, sem erro', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        id: 'loc_1',
        userId: 'user_1',
        blindpayReceiverId: 're_1',
        country: 'BR',
        kycStatus: BlindPayKycStatus.APPROVED,
      });
      mockBlindPay.getReceiver.mockRejectedValue(
        new BlindPayUpstreamError({
          statusCode: 404,
          code: 'BLINDPAY_NOT_FOUND',
          message: 'not found',
        }),
      );

      await expect(service.applyWebhookStatus('re_1')).resolves.toBeUndefined();
      expect(mockPrisma.blindPayReceiver.update).not.toHaveBeenCalled();
    });

    it('ignores webhooks for customers it does not know', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(null);

      await expect(
        service.applyWebhookStatus('re_unknown'),
      ).resolves.toBeUndefined();
      expect(mockBlindPay.getReceiver).not.toHaveBeenCalled();
      expect(mockPrisma.blindPayReceiver.update).not.toHaveBeenCalled();
    });
  });

  describe('resubmitReceiver multi-rail', () => {
    const SPEI_DETAILS = {
      beneficiary_name: 'Juan Pérez',
      spei_protocol: 'clabe',
      spei_clabe: '012345678901234567',
    };
    const MX_RECEIVER = {
      ...REJECTED_RECEIVER,
      country: 'MX',
      bankAccounts: [
        { id: 'ba_1', type: 'spei_bitso', pixKey: null, details: SPEI_DETAILS },
      ],
    };

    beforeEach(() => {
      mockBlindPay.createReceiver.mockResolvedValue({ id: 're_new' });
      mockBlindPay.createBankAccount.mockResolvedValue({ id: 'bp_ba_new' });
      mockBlindPay.createBlockchainWallet.mockResolvedValue({
        id: 'bp_bw_new',
      });
    });

    it('recria o customer no país salvo e a conta SPEI a partir de details, com o titular novo', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(MX_RECEIVER);

      await service.resubmitReceiver(RESUBMIT_DTO);

      expect(mockBlindPay.createReceiver).toHaveBeenCalledWith(
        expect.objectContaining({ country: 'MX', kyc_type: 'standard' }),
      );
      // O titular salvo era o da tentativa recusada ("Juan Pérez"): a conta
      // recriada segue o nome reenviado, na BlindPay e no banco local.
      expect(mockBlindPay.createBankAccount).toHaveBeenCalledWith('re_new', {
        ...SPEI_DETAILS,
        beneficiary_name: 'Maria Silva',
        type: 'spei_bitso',
        name: 'Maria Silva',
      });
      expect(mockPrisma.blindPayBankAccount.update).toHaveBeenCalledWith({
        where: { id: 'ba_1' },
        data: {
          blindpayBankAccountId: 'bp_ba_new',
          details: { ...SPEI_DETAILS, beneficiary_name: 'Maria Silva' },
        },
      });
    });

    it('recusa trocar de país no reenvio', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(MX_RECEIVER);

      await expect(
        service.resubmitReceiver({ ...RESUBMIT_DTO, country: 'BR' }),
      ).rejects.toMatchObject({
        response: { code: 'RECEIVER_COUNTRY_MISMATCH' },
      });
      expect(mockBlindPay.createReceiver).not.toHaveBeenCalled();
    });

    it('não cria customer novo quando uma conta não-Pix não é reconstruível', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        ...MX_RECEIVER,
        bankAccounts: [
          { id: 'ba_1', type: 'spei_bitso', pixKey: null, details: null },
        ],
      });

      await expect(
        service.resubmitReceiver(RESUBMIT_DTO),
      ).rejects.toMatchObject({
        response: { code: 'BANK_ACCOUNT_NOT_REBUILDABLE' },
      });
      expect(mockBlindPay.createReceiver).not.toHaveBeenCalled();
    });

    it('conta Pix sem chave continua reconstruível', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        ...REJECTED_RECEIVER,
        country: 'BR',
        bankAccounts: [
          { id: 'ba_1', type: 'pix', pixKey: null, details: null },
        ],
      });

      await service.resubmitReceiver(RESUBMIT_DTO);

      expect(mockBlindPay.createBankAccount).toHaveBeenCalledWith('re_new', {
        type: 'pix',
        name: 'Maria Silva',
        pix_key: undefined,
      });
    });

    it('CO exige KYC enhanced também no reenvio', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        ...REJECTED_RECEIVER,
        country: 'CO',
        bankAccounts: [],
      });

      await expect(
        service.resubmitReceiver(RESUBMIT_DTO),
      ).rejects.toMatchObject({
        response: { code: 'KYC_ENHANCED_FIELDS_REQUIRED' },
      });

      await service.resubmitReceiver({
        ...RESUBMIT_DTO,
        sourceOfFundsDocType: 'salary',
        sourceOfFundsDocFile: 'https://files.example.com/doc.pdf',
        purposeOfTransactions: 'personal_or_living_expenses',
        proofOfAddressDocType: 'UTILITY_BILL',
        proofOfAddressDocFile: 'https://files.example.com/endereco.pdf',
      });
      expect(mockBlindPay.createReceiver).toHaveBeenCalledTimes(1);
      expect(mockBlindPay.createReceiver).toHaveBeenCalledWith(
        expect.objectContaining({
          country: 'CO',
          kyc_type: 'enhanced',
          proof_of_address_doc_type: 'UTILITY_BILL',
          proof_of_address_doc_file: 'https://files.example.com/endereco.pdf',
        }),
      );
    });

    it('recria a conta ACH COP com o nome e o sobrenome novos', async () => {
      const ACH_COP_DETAILS = {
        ach_cop_beneficiary_first_name: 'Fail',
        ach_cop_beneficiary_last_name: 'Rojas',
        ach_cop_document_id: '1020304050',
        ach_cop_document_type: 'CC',
        ach_cop_email: 'maria@example.com',
        ach_cop_bank_code: '007',
        ach_cop_bank_account: '12345678901',
        account_type: 'saving',
      };
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        ...REJECTED_RECEIVER,
        country: 'CO',
        bankAccounts: [
          {
            id: 'ba_1',
            type: 'ach_cop_bitso',
            pixKey: null,
            details: ACH_COP_DETAILS,
          },
        ],
      });

      await service.resubmitReceiver({
        ...RESUBMIT_DTO,
        sourceOfFundsDocType: 'salary',
        sourceOfFundsDocFile: 'https://files.example.com/doc.pdf',
        purposeOfTransactions: 'protect_wealth',
        proofOfAddressDocType: 'UTILITY_BILL',
        proofOfAddressDocFile: 'https://files.example.com/endereco.pdf',
      });

      const renamed = {
        ...ACH_COP_DETAILS,
        ach_cop_beneficiary_first_name: 'Maria',
        ach_cop_beneficiary_last_name: 'Silva',
      };
      expect(mockBlindPay.createBankAccount).toHaveBeenCalledWith('re_new', {
        ...renamed,
        type: 'ach_cop_bitso',
        name: 'Maria Silva',
      });
      expect(mockPrisma.blindPayBankAccount.update).toHaveBeenCalledWith({
        where: { id: 'ba_1' },
        data: { blindpayBankAccountId: 'bp_ba_new', details: renamed },
      });
    });
  });

  describe('analyzeFile (pré-análise da foto)', () => {
    const FILE = {
      buffer: Buffer.from('foto'),
      originalname: 'frente.jpg',
      mimetype: 'image/jpeg',
    };

    it.each([
      ['high', 'good'],
      ['medium', 'attention'],
      ['low', 'risk'],
    ])('nível %s → %s', async (rate, quality) => {
      mockBlindPay.analyzeFile.mockResolvedValue({
        approval_rate: rate,
        description: 'english text',
      });

      await expect(service.analyzeFile(FILE, 'document')).resolves.toEqual({
        quality,
      });
    });

    it('manda o tipo da BlindPay e não devolve a frase em inglês', async () => {
      mockBlindPay.analyzeFile.mockResolvedValue({
        approval_rate: 'high',
        description: 'Looks good',
      });

      const result = await service.analyzeFile(FILE, 'address_proof');

      expect(mockBlindPay.analyzeFile).toHaveBeenCalledWith(
        FILE.buffer,
        'frente.jpg',
        'image/jpeg',
        'proof_of_address',
      );
      expect(result).toEqual({ quality: 'good' });
    });

    it('falha ou nível estranho: unknown, sem bloquear', async () => {
      mockBlindPay.analyzeFile.mockRejectedValue(new Error('422'));
      await expect(service.analyzeFile(FILE, 'selfie')).resolves.toEqual({
        quality: 'unknown',
      });

      mockBlindPay.analyzeFile.mockResolvedValue({ approval_rate: 'great' });
      await expect(service.analyzeFile(FILE, 'selfie')).resolves.toEqual({
        quality: 'unknown',
      });
    });
  });

  describe('fileLinkFor (link da foto enviada)', () => {
    const RECEIVER = { blindpayReceiverId: 're_1' };

    it('lê o endereço no cadastro da pessoa e devolve o link de 1 hora', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({
        id_doc_front_file: 'https://files.blindpay/front.jpg',
        selfie_file: 'https://files.blindpay/selfie.jpg',
      });
      mockBlindPay.presignFile.mockResolvedValue({
        file_url: 'https://signed/front.jpg?sig=1',
        expires_at: '2026-12-08T13:00:00.000Z',
      });

      const link = await service.fileLinkFor(RECEIVER, 'document_front');

      expect(mockBlindPay.getReceiver).toHaveBeenCalledWith('re_1');
      expect(mockBlindPay.presignFile).toHaveBeenCalledWith(
        'https://files.blindpay/front.jpg',
      );
      expect(link).toEqual({
        url: 'https://signed/front.jpg?sig=1',
        expiresAt: '2026-12-08T13:00:00.000Z',
      });
    });

    it('arquivo que não faz parte do cadastro: 404 KYC_FILE_NOT_FOUND', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({ id_doc_back_file: null });

      await expect(
        service.fileLinkFor(RECEIVER, 'document_back'),
      ).rejects.toMatchObject({ response: { code: 'KYC_FILE_NOT_FOUND' } });
      expect(mockBlindPay.presignFile).not.toHaveBeenCalled();
    });
  });

  describe('avisos do cadastro', () => {
    const RECEIVER = {
      id: 'loc_1',
      userId: 'user_1',
      blindpayReceiverId: 're_1',
      country: 'BR',
      kycStatus: BlindPayKycStatus.VERIFYING,
    };
    const notifyInput = (n = 0) => mockNotifications.notify.mock.calls[n][0];

    beforeEach(() => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue(RECEIVER);
      mockBlindPay.getReceiver.mockReset();
      mockBlindPay.getRfi.mockReset();
    });

    it('recusa com um item: "ação necessária" com o nome do documento', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'rejected',
        kyc_warnings: [
          { code: 'DOCUMENT_FRONT_MISSING', message: 'front missing' },
        ],
        id_doc_type: 'ID_CARD',
      });

      await service.applyWebhookStatus('re_1');

      const input = notifyInput();
      expect(input).toMatchObject({
        userId: 'user_1',
        type: 'KYC_ACTION_REQUIRED',
        dedupeKey: 'kyc:re_1:REJECTED',
      });
      expect(input.localized('pt-BR')).toEqual({
        title: 'Cadastro Pix: ação necessária',
        body: 'É necessário enviar uma nova foto da frente do RG.',
      });
      expect(input.localized('es').body).toBe(
        'Es necesario enviar una nueva foto del frente del RG.',
      );
    });

    it('recusa com vários itens: lê o cadastro uma vez só', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'rejected',
        kyc_warnings: [{ code: 'GLARE_DETECTED' }, { code: 'FACE_BLUR' }],
      });

      await service.applyWebhookStatus('re_1');

      expect(mockBlindPay.getReceiver).toHaveBeenCalledTimes(1);
      expect(notifyInput().type).toBe('KYC_ACTION_REQUIRED');
      expect(notifyInput().localized('pt-BR').body).toBe(
        'É necessário reenviar alguns itens do cadastro.',
      );
    });

    it('cadastro sem o tipo do documento: avisa com "do documento"', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'rejected',
        kyc_warnings: [{ code: 'DOCUMENT_BACK_MISSING' }],
      });

      await service.applyWebhookStatus('re_1');

      expect(notifyInput().localized('pt-BR').body).toBe(
        'É necessário enviar uma nova foto do verso do documento.',
      );
    });

    it('fraude, motivo desconhecido ou sem aviso: "não aprovado"', async () => {
      for (const warnings of [[{ code: 'FAKE_ID' }], [{ code: 'NEW' }], null]) {
        mockNotifications.notify.mockClear();
        mockBlindPay.getReceiver.mockResolvedValue({
          kyc_status: 'rejected',
          kyc_warnings: warnings,
        });
        await service.applyWebhookStatus('re_1');
        expect(notifyInput()).toMatchObject({
          type: 'KYC_REJECTED',
          dedupeKey: 'kyc:re_1:REJECTED',
        });
        expect(notifyInput().localized('pt-BR').title).toBe(
          'Cadastro Pix não aprovado',
        );
      }
    });

    it('aprovado fora do Brasil, no idioma do aparelho', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        ...RECEIVER,
        country: 'MX',
      });
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'approved' });

      await service.applyWebhookStatus('re_1');

      expect(notifyInput().type).toBe('KYC_APPROVED');
      expect(notifyInput().localized('es')).toEqual({
        title: 'Registro aprobado',
        body: 'Ya puedes depositar y retirar.',
      });
    });

    it('no poll, usa o documento do cadastro já lido', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'rejected',
        kyc_warnings: [{ code: 'DOCUMENT_FRONT_MISSING' }],
        id_doc_type: 'DRIVERS',
      });

      await service.getKycStatus('user_1');

      expect(mockBlindPay.getReceiver).toHaveBeenCalledTimes(1);
      expect(notifyInput().localized('pt-BR').body).toBe(
        'É necessário enviar uma nova foto da frente da CNH.',
      );
    });

    it('pedido de informação: guarda o prazo e avisa com a data', async () => {
      mockBlindPay.getRfi.mockResolvedValue({
        id: 'rfi_1',
        status: 'pending',
        expires_at: '2026-12-26T15:00:00.000Z',
      });
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'compliance_request',
      });

      await service.applyWebhookStatus('re_1');

      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith({
        where: { id: 'loc_1' },
        data: { rfiExpiresAt: new Date('2026-12-26T15:00:00.000Z') },
      });
      expect(notifyInput()).toMatchObject({
        type: 'KYC_INFO_REQUESTED',
        dedupeKey: 'kyc:re_1:RFI:rfi_1',
      });
      expect(notifyInput().localized('pt-BR')).toEqual({
        title: 'Informações adicionais necessárias',
        body: 'Envie as informações solicitadas até 26/12.',
      });
    });

    it('pedido de informação no poll: busca o pedido uma vez só', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'compliance_request',
      });
      mockBlindPay.getRfi.mockResolvedValue({
        id: 'rfi_2',
        status: 'pending',
        expires_at: '2026-12-26T15:00:00.000Z',
      });

      const result = await service.getKycStatus('user_1');

      expect(mockBlindPay.getRfi).toHaveBeenCalledTimes(1);
      expect(result.rfi).toMatchObject({ id: 'rfi_2' });
      expect(notifyInput().dedupeKey).toBe('kyc:re_1:RFI:rfi_2');
    });

    it('pedido não lido no poll: avisa sem data e devolve o erro', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'compliance_request',
      });
      mockBlindPay.getRfi.mockRejectedValue(new Error('BlindPay fora'));

      await expect(service.getKycStatus('user_1')).rejects.toThrow(
        'BlindPay fora',
      );
      expect(mockBlindPay.getRfi).toHaveBeenCalledTimes(1);
      expect(notifyInput().type).toBe('KYC_INFO_REQUESTED');
      expect(notifyInput().localized('pt-BR').body).toBe(
        'Envie as informações solicitadas.',
      );
    });

    it('de um estado de pedido para o outro: sem aviso novo', async () => {
      mockPrisma.blindPayReceiver.findUnique.mockResolvedValue({
        ...RECEIVER,
        kycStatus: BlindPayKycStatus.COMPLIANCE_REQUEST,
      });
      mockBlindPay.getReceiver.mockResolvedValue({
        kyc_status: 'approved_rfi',
      });
      mockBlindPay.getRfi.mockResolvedValue(null);

      await service.applyWebhookStatus('re_1');

      expect(mockNotifications.notify).not.toHaveBeenCalled();
    });

    it('fora do pedido de informação, o prazo é apagado', async () => {
      mockBlindPay.getReceiver.mockResolvedValue({ kyc_status: 'approved' });

      await service.applyWebhookStatus('re_1');

      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ rfiExpiresAt: null }),
        }),
      );
    });

    it('a resposta ao pedido apaga o prazo', async () => {
      mockBlindPay.getRfi.mockResolvedValue({
        id: 'rfi_1',
        status: 'pending',
        request: [
          {
            title: 'Business',
            description: 'desc',
            fields: [{ key: 'activity', label: 'Atividade', required: true }],
          },
        ],
      });
      mockBlindPay.submitRfi.mockResolvedValue({ success: true });

      await service.submitRfi('user_1', { activity: 'Fintech' });

      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ rfiExpiresAt: null }),
        }),
      );
    });
  });

  describe('fillMissingRfiDeadlines (prazo que ficou sem ler)', () => {
    const DEADLINE = new Date('2026-12-26T15:00:00.000Z');

    beforeEach(() => {
      mockBlindPay.getRfi.mockReset();
      mockPrisma.blindPayReceiver.update.mockClear();
    });

    it('lê de novo o pedido aberto sem prazo e grava o prazo', async () => {
      mockPrisma.blindPayReceiver.findMany.mockResolvedValue([
        { id: 'loc_1', blindpayReceiverId: 're_1' },
        { id: 'loc_2', blindpayReceiverId: 're_2' },
      ]);
      mockBlindPay.getRfi
        .mockResolvedValueOnce({
          id: 'rfi_1',
          status: 'pending',
          expires_at: DEADLINE.toISOString(),
        })
        .mockRejectedValueOnce(new Error('BlindPay fora'));

      await expect(service.fillMissingRfiDeadlines()).resolves.toBe(1);

      expect(mockPrisma.blindPayReceiver.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            kycStatus: {
              in: [
                BlindPayKycStatus.COMPLIANCE_REQUEST,
                BlindPayKycStatus.APPROVED_RFI,
              ],
            },
            rfiExpiresAt: null,
          },
        }),
      );
      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith({
        where: { id: 'loc_1' },
        data: { rfiExpiresAt: DEADLINE },
      });
    });

    it('pedido sem prazo na BlindPay: nada gravado', async () => {
      mockPrisma.blindPayReceiver.findMany.mockResolvedValue([
        { id: 'loc_1', blindpayReceiverId: 're_1' },
      ]);
      mockBlindPay.getRfi.mockResolvedValueOnce({
        id: 'rfi_1',
        status: 'pending',
        expires_at: null,
      });

      await expect(service.fillMissingRfiDeadlines()).resolves.toBe(0);
      expect(mockPrisma.blindPayReceiver.update).not.toHaveBeenCalled();
    });
  });

  describe('sendRfiReminders (lembrete do prazo)', () => {
    // 23/12 às 9h em São Paulo; prazo em 26/12.
    const NOW = new Date('2026-12-23T12:00:00.000Z');
    const DEADLINE = new Date('2026-12-26T15:00:00.000Z');
    const DUE = {
      id: 'loc_1',
      userId: 'user_1',
      blindpayReceiverId: 're_1',
      country: 'BR',
      rfiExpiresAt: DEADLINE,
    };
    const PENDING = {
      id: 'rfi_1',
      status: 'pending',
      expires_at: DEADLINE.toISOString(),
    };

    beforeEach(() => {
      mockBlindPay.getRfi.mockReset();
      mockPrisma.blindPayReceiver.findMany.mockResolvedValue([DUE]);
    });

    it('busca só pedidos abertos com prazo nos próximos 4 dias', async () => {
      mockBlindPay.getRfi.mockResolvedValue(PENDING);

      await service.sendRfiReminders(NOW);

      expect(mockPrisma.blindPayReceiver.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            kycStatus: {
              in: [
                BlindPayKycStatus.COMPLIANCE_REQUEST,
                BlindPayKycStatus.APPROVED_RFI,
              ],
            },
            rfiExpiresAt: {
              gt: NOW,
              lte: new Date('2026-12-27T12:00:00.000Z'),
            },
          },
        }),
      );
    });

    it('3 dias antes, a partir das 9h, sem resposta: avisa uma vez por pedido', async () => {
      mockBlindPay.getRfi.mockResolvedValue(PENDING);

      await expect(service.sendRfiReminders(NOW)).resolves.toBe(1);

      const input = mockNotifications.notify.mock.calls[0][0];
      expect(input).toMatchObject({
        userId: 'user_1',
        type: 'KYC_INFO_REMINDER',
        dedupeKey: 'kyc:re_1:RFI_REMINDER:rfi_1',
      });
      expect(input.localized('pt-BR')).toEqual({
        title: 'Prazo de resposta: 3 dias',
        body: 'Envie as informações solicitadas até 26/12.',
      });
    });

    it('antes das 9h ou em outro dia: nada, sem chamar a BlindPay', async () => {
      for (const now of [
        new Date('2026-12-23T11:59:00.000Z'),
        new Date('2026-12-22T15:00:00.000Z'),
      ]) {
        await expect(service.sendRfiReminders(now)).resolves.toBe(0);
      }
      expect(mockBlindPay.getRfi).not.toHaveBeenCalled();
      expect(mockNotifications.notify).not.toHaveBeenCalled();
    });

    it('pedido já respondido: sem lembrete', async () => {
      mockBlindPay.getRfi.mockResolvedValue({
        ...PENDING,
        status: 'submitted',
      });

      await expect(service.sendRfiReminders(NOW)).resolves.toBe(0);
      expect(mockNotifications.notify).not.toHaveBeenCalled();
    });

    it('prazo mudou: guarda o novo e só avisa no dia certo', async () => {
      mockBlindPay.getRfi.mockResolvedValue({
        ...PENDING,
        expires_at: '2026-12-30T15:00:00.000Z',
      });

      await expect(service.sendRfiReminders(NOW)).resolves.toBe(0);
      expect(mockPrisma.blindPayReceiver.update).toHaveBeenCalledWith({
        where: { id: 'loc_1' },
        data: { rfiExpiresAt: new Date('2026-12-30T15:00:00.000Z') },
      });
    });

    it('falha num pedido não impede os outros', async () => {
      mockPrisma.blindPayReceiver.findMany.mockResolvedValue([
        DUE,
        { ...DUE, id: 'loc_2', userId: 'user_2', blindpayReceiverId: 're_2' },
      ]);
      mockBlindPay.getRfi
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ ...PENDING, id: 'rfi_2' });

      await expect(service.sendRfiReminders(NOW)).resolves.toBe(1);
      expect(mockNotifications.notify.mock.calls[0][0].dedupeKey).toBe(
        'kyc:re_2:RFI_REMINDER:rfi_2',
      );
    });

    it('usa o fuso do país (México)', async () => {
      const deadline = new Date('2026-12-26T18:00:00.000Z');
      mockPrisma.blindPayReceiver.findMany.mockResolvedValue([
        { ...DUE, country: 'MX', rfiExpiresAt: deadline },
      ]);
      mockBlindPay.getRfi.mockResolvedValue({
        ...PENDING,
        expires_at: deadline.toISOString(),
      });

      // 8h na Cidade do México: ainda não.
      await expect(
        service.sendRfiReminders(new Date('2026-12-23T14:00:00.000Z')),
      ).resolves.toBe(0);
      // 9h: avisa.
      await expect(
        service.sendRfiReminders(new Date('2026-12-23T15:00:00.000Z')),
      ).resolves.toBe(1);
    });
  });

  describe('isReminderTime', () => {
    it('conta 3 dias de calendário a partir do dia do prazo no fuso do país', () => {
      // 02:00 UTC do dia 26 é dia 25 em São Paulo: lembrete no dia 22.
      const deadline = new Date('2026-12-26T02:00:00.000Z');
      const tz = 'America/Sao_Paulo';
      expect(
        isReminderTime(new Date('2026-12-22T12:00:00.000Z'), deadline, tz),
      ).toBe(true);
      expect(
        isReminderTime(new Date('2026-12-23T12:00:00.000Z'), deadline, tz),
      ).toBe(false);
    });

    it('atravessa a virada do mês e do ano', () => {
      expect(
        isReminderTime(
          new Date('2026-12-30T13:00:00.000Z'),
          new Date('2027-01-02T15:00:00.000Z'),
          'America/Bogota',
        ),
      ).toBe(false);
      expect(
        isReminderTime(
          new Date('2026-12-30T14:00:00.000Z'),
          new Date('2027-01-02T15:00:00.000Z'),
          'America/Bogota',
        ),
      ).toBe(true);
    });
  });
});
