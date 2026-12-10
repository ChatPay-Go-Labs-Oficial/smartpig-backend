import { BlindPayKycStatus } from '@prisma/client';
import type { BlindPayRfi } from '../../blindpay/dto/blindpay.dto';
import type { RampKycService } from '../kyc.service';
import { BlindPayKycProvider, blindPayKycState } from './blindpay-kyc.provider';

const RFI: BlindPayRfi = {
  id: 'rfi_1',
  customer_id: 're_1',
  instance_id: 'in_1',
  status: 'pending',
  request: [],
  response: {},
  expires_at: '2026-12-30T10:00:00.000Z',
  submitted_at: null,
  created_at: '2026-12-03T10:00:00.000Z',
};

const RECEIVER = {
  id: 'loc_1',
  userId: 'u1',
  blindpayReceiverId: 're_1',
  name: 'Prueba',
  taxId: null,
  tosId: null,
  country: 'MX',
  kycStatus: BlindPayKycStatus.COMPLIANCE_REQUEST,
  kycWarnings: null,
  rejectionReason: null,
  kycUpdatedAt: null,
  rfiExpiresAt: new Date('2026-12-28T10:00:00Z'),
  rfiAnsweredAt: null,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  updatedAt: new Date('2026-12-01T10:00:00Z'),
};

describe('blindPayKycState (situação da BlindPay no formato neutro)', () => {
  const base = { warnings: null, rfi: null, country: 'MX' };

  it('verifying (e pending_review, gravado igual): em análise', () => {
    expect(
      blindPayKycState({ ...base, kycStatus: BlindPayKycStatus.VERIFYING }),
    ).toEqual({ status: 'in_review', rejection: null, infoRequest: null });
  });

  it('aprovado', () => {
    expect(
      blindPayKycState({ ...base, kycStatus: BlindPayKycStatus.APPROVED })
        .status,
    ).toBe('approved');
  });

  it('recusado: o motivo pelos avisos, na mesma regra dos avisos do celular', () => {
    expect(
      blindPayKycState({
        ...base,
        kycStatus: BlindPayKycStatus.REJECTED,
        warnings: [{ code: 'GLARE_DETECTED' }],
      }).rejection,
    ).toEqual({
      type: 'fix',
      fixes: [{ item: 'document', reason: 'glare', sides: 'both' }],
    });
    expect(
      blindPayKycState({
        ...base,
        kycStatus: BlindPayKycStatus.REJECTED,
        warnings: [{ code: 'FAKE_ID' }],
      }).rejection,
    ).toEqual({ type: 'final', reason: 'blocked' });
  });

  it('recusado sem motivo conhecido: refazer o cadastro', () => {
    expect(
      blindPayKycState({
        ...base,
        kycStatus: BlindPayKycStatus.REJECTED,
        warnings: [{ code: 'ALGO_NOVO' }],
      }).rejection,
    ).toEqual({ type: 'redo' });
  });

  it('compliance_request: pedido aberto, com depósito e saque suspensos', () => {
    expect(
      blindPayKycState({
        ...base,
        kycStatus: BlindPayKycStatus.COMPLIANCE_REQUEST,
        rfi: RFI,
      }),
    ).toEqual({
      status: 'info_requested',
      rejection: null,
      infoRequest: {
        open: true,
        answered: false,
        answeredAt: null,
        createdAt: new Date('2026-12-03T10:00:00.000Z'),
        deadline: new Date('2026-12-30T10:00:00.000Z'),
        paused: true,
      },
    });
  });

  it('approved_rfi: pedido aberto sem suspender depósito e saque', () => {
    expect(
      blindPayKycState({
        ...base,
        kycStatus: BlindPayKycStatus.APPROVED_RFI,
        rfi: RFI,
      }).infoRequest?.paused,
    ).toBe(false);
  });

  it('pedido já respondido na BlindPay', () => {
    const info = blindPayKycState({
      ...base,
      kycStatus: BlindPayKycStatus.COMPLIANCE_REQUEST,
      rfi: {
        ...RFI,
        status: 'submitted',
        submitted_at: '2026-12-04T10:00:00.000Z',
      },
    }).infoRequest;

    expect(info).toMatchObject({
      open: false,
      answered: true,
      answeredAt: new Date('2026-12-04T10:00:00.000Z'),
    });
  });

  it('sem o pedido em mãos: o prazo guardado', () => {
    expect(
      blindPayKycState({
        ...base,
        kycStatus: BlindPayKycStatus.COMPLIANCE_REQUEST,
        storedDeadline: new Date('2026-12-28T10:00:00Z'),
      }).infoRequest,
    ).toMatchObject({
      open: false,
      answered: false,
      deadline: new Date('2026-12-28T10:00:00Z'),
    });
  });
});

describe('BlindPayKycProvider', () => {
  const kyc = {
    refreshStatus: jest.fn(),
    rfiFor: jest.fn(),
    fileLinkFor: jest.fn(),
  };
  const provider = new BlindPayKycProvider(kyc as unknown as RampKycService);

  beforeEach(() => jest.clearAllMocks());

  it('consulta pelo serviço de hoje (grava e avisa) e traduz', async () => {
    kyc.refreshStatus.mockResolvedValue({
      kycStatus: BlindPayKycStatus.COMPLIANCE_REQUEST,
      warnings: null,
      rfi: RFI,
      rejectionReason: null,
      canResubmit: false,
      updatedAt: new Date(),
    });

    const state = await provider.getState(RECEIVER);

    expect(kyc.refreshStatus).toHaveBeenCalledWith(RECEIVER);
    expect(state.status).toBe('info_requested');
    expect(state.infoRequest?.deadline).toEqual(
      new Date('2026-12-30T10:00:00.000Z'),
    );
  });

  it('a situação guardada sai do banco, sem consultar', () => {
    const state = provider.storedState(RECEIVER);

    expect(kyc.refreshStatus).not.toHaveBeenCalled();
    expect(state.infoRequest?.deadline).toEqual(
      new Date('2026-12-28T10:00:00Z'),
    );
  });

  it('pedido de informação e link da foto pelo serviço de hoje', async () => {
    kyc.rfiFor.mockResolvedValue(RFI);
    kyc.fileLinkFor.mockResolvedValue({ url: 'u', expiresAt: 'e' });

    await expect(provider.getInfoRequest(RECEIVER)).resolves.toBe(RFI);
    await expect(provider.fileLink(RECEIVER, 'selfie')).resolves.toEqual({
      url: 'u',
      expiresAt: 'e',
    });
    expect(kyc.fileLinkFor).toHaveBeenCalledWith(RECEIVER, 'selfie');
  });
});
