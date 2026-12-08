import { Injectable } from '@nestjs/common';
import { BlindPayKycStatus, type BlindPayReceiver } from '@prisma/client';
import type { BlindPayRfi } from '../../blindpay/dto/blindpay.dto';
import { RampKycService } from '../kyc.service';
import { kycRejectionOf, type KycRejection } from '../kyc-rejection';
import type { KycFileItem } from '../kyc-files';
import type { KycSituationRejection, ProviderKycState } from '../kyc-situation';
import type { KycFileLink, KycProviderAdapter } from './kyc-provider';

/**
 * O cadastro da BlindPay atrás da interface de provedor (peça 1c). O serviço
 * do cadastro de hoje (`RampKycService`) segue fazendo o trabalho: consultar,
 * gravar, avisar, ler o pedido de informação e o link da foto. Aqui fica só a
 * tradução da situação da BlindPay para o formato neutro.
 */
@Injectable()
export class BlindPayKycProvider implements KycProviderAdapter<BlindPayReceiver> {
  readonly id = 'blindpay' as const;

  constructor(private readonly kyc: RampKycService) {}

  async getState(receiver: BlindPayReceiver): Promise<ProviderKycState> {
    const result = await this.kyc.refreshStatus(receiver);
    return blindPayKycState({
      kycStatus: result.kycStatus,
      warnings: result.warnings,
      rfi: result.rfi,
      country: receiver.country,
    });
  }

  storedState(receiver: BlindPayReceiver): ProviderKycState {
    return blindPayKycState({
      kycStatus: receiver.kycStatus,
      warnings: receiver.kycWarnings,
      rfi: null,
      country: receiver.country,
      storedDeadline: receiver.rfiExpiresAt,
    });
  }

  getInfoRequest(receiver: BlindPayReceiver): Promise<BlindPayRfi | null> {
    return this.kyc.rfiFor(receiver);
  }

  fileLink(
    receiver: BlindPayReceiver,
    item: KycFileItem,
  ): Promise<KycFileLink> {
    return this.kyc.fileLinkFor(receiver, item);
  }
}

/**
 * A situação da BlindPay no formato neutro.
 *
 * - `verifying` (e `pending_review`, gravado como `VERIFYING`): em análise.
 * - `compliance_request`: pedido de informação, com depósito e saque
 *   suspensos até a resposta; `approved_rfi`: com eles ativos.
 * - `rejected`: o motivo pelos avisos (`kyc-rejection`); sem motivo conhecido,
 *   refazer o cadastro.
 *
 * Sem o pedido em mãos (`rfi: null`, como na lista sem consulta), o prazo é o
 * guardado e o pedido conta como não aberto: vale a resposta feita pelo app.
 */
export function blindPayKycState(input: {
  kycStatus: BlindPayKycStatus;
  warnings: unknown;
  rfi: BlindPayRfi | null;
  country: string;
  storedDeadline?: Date | null;
}): ProviderKycState {
  switch (input.kycStatus) {
    case BlindPayKycStatus.APPROVED:
      return { status: 'approved', rejection: null, infoRequest: null };
    case BlindPayKycStatus.REJECTED:
      return {
        status: 'rejected',
        rejection: neutralRejection(
          kycRejectionOf(input.warnings, input.country),
        ),
        infoRequest: null,
      };
    case BlindPayKycStatus.COMPLIANCE_REQUEST:
    case BlindPayKycStatus.APPROVED_RFI: {
      const rfi = input.rfi;
      return {
        status: 'info_requested',
        rejection: null,
        infoRequest: {
          open: rfi?.status === 'pending',
          answered: rfi?.status === 'submitted',
          answeredAt: parseDate(rfi?.submitted_at),
          createdAt: parseDate(rfi?.created_at),
          deadline: parseDate(rfi?.expires_at) ?? input.storedDeadline ?? null,
          paused: input.kycStatus === BlindPayKycStatus.COMPLIANCE_REQUEST,
        },
      };
    }
    default:
      return { status: 'in_review', rejection: null, infoRequest: null };
  }
}

/** O motivo desconhecido da regra de recusa vira "refazer o cadastro". */
function neutralRejection(rejection: KycRejection): KycSituationRejection {
  return rejection.type === 'unknown' ? { type: 'redo' } : rejection;
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}
