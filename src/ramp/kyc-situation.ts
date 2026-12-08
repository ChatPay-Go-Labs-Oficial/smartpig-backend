import type { RampProvider } from './ramp-capabilities.service';
import type { KycFinalReason, KycFix } from './kyc-rejection';

/**
 * Situação do cadastro em formato neutro, igual para qualquer provedor (peça
 * 1c da Tranche 2, critérios 4 e 6 do entregável). É o que o app mostra em
 * "Sua verificação", na Carteira, na Home, no Perfil e no Depositar e Sacar.
 *
 * - `not_started`: sem cadastro no país.
 * - `incomplete`: cadastro criado sem a conta dos saques ou sem a carteira (o
 *   envio parou no meio); `missing` diz o que falta. Na Etherfuse (peça 1d),
 *   o que a pessoa ainda precisa dar: RFC, profissão, comprovante, selfie.
 * - `in_review`: em análise. Também o pedido de informação já respondido
 *   (`answeredAt`), antes de o provedor mudar a situação.
 * - `approved`: aprovado.
 * - `rejected`: recusado; `rejection` diz o que fazer.
 * - `info_requested`: pedido de informação aberto, com o prazo e se depósito e
 *   saque ficam suspensos até a resposta (`paused`). O conteúdo do pedido
 *   segue na rota de hoje (`GET ramp/receiver/rfi`).
 *
 * Os textos ficam no app, em português e espanhol: daqui saem só códigos.
 */
export type KycSituationStatus =
  | 'not_started'
  | 'incomplete'
  | 'in_review'
  | 'approved'
  | 'rejected'
  | 'info_requested';

/**
 * O que falta num envio que parou no meio. Os quatro últimos são do cadastro
 * da Etherfuse (peça 1d); `selfie` é a tela da Etherfuse, que também mostra
 * os termos dela.
 */
export type KycMissingItem =
  | 'payout_account'
  | 'wallet'
  | 'tax_id'
  | 'occupation'
  | 'address_proof'
  | 'selfie';

/**
 * O que fazer com uma recusa:
 * - `fix`: reenviar só alguns itens (quais, com o motivo de cada);
 * - `redo`: refazer o cadastro inteiro (motivo desconhecido ou sem aviso);
 * - `final`: sem reenvio (duplicado ou bloqueado).
 */
export type KycSituationRejection =
  | { type: 'fix'; fixes: KycFix[] }
  | { type: 'redo' }
  | { type: 'final'; reason: KycFinalReason };

export interface KycSituation {
  country: string;
  status: KycSituationStatus;
  /** Quem faz o cadastro no país; `null` sem cadastro. */
  provider: RampProvider | null;
  /** O último envio: o do cadastro ou o do último reenvio. */
  submittedAt: string | null;
  /** Recusado com reenvio possível. */
  canResubmit: boolean;
  missing: KycMissingItem[] | null;
  /** Em análise depois de responder a um pedido de informação. */
  answeredAt: string | null;
  rejection: KycSituationRejection | null;
  infoRequest: { deadline: string | null; paused: boolean } | null;
}

/** A situação no provedor, já traduzida (vem da interface de provedor). */
export interface ProviderKycState {
  status: 'in_review' | 'approved' | 'rejected' | 'info_requested';
  /** Só quando recusado. */
  rejection: KycSituationRejection | null;
  /** Só com pedido de informação. */
  infoRequest: ProviderInfoRequest | null;
}

export interface ProviderInfoRequest {
  /** O pedido está aberto, à espera da resposta. */
  open: boolean;
  /** O provedor já tem a resposta, mas ainda não mudou a situação. */
  answered: boolean;
  /** Quando o provedor recebeu a resposta, se ele diz. */
  answeredAt: Date | null;
  createdAt: Date | null;
  deadline: Date | null;
  /** Depósito e saque suspensos até a resposta. */
  paused: boolean;
}

/** O que o banco sabe do cadastro, sem perguntar ao provedor. */
export interface LocalKycFacts {
  country: string;
  provider: RampProvider;
  createdAt: Date;
  /** O último reenvio, se houve. */
  lastResubmittedAt: Date | null;
  /** A resposta ao pedido de informação feita pelo app. */
  rfiAnsweredAt: Date | null;
  hasPayoutAccount: boolean;
  hasWallet: boolean;
}

export function notStartedSituation(country: string): KycSituation {
  return {
    country,
    status: 'not_started',
    provider: null,
    submittedAt: null,
    canResubmit: false,
    missing: null,
    answeredAt: null,
    rejection: null,
    infoRequest: null,
  };
}

/**
 * Junta o que o banco sabe com a situação no provedor. A mesma regra que o app
 * usava (`lib/kyc/situation.ts`), agora numa fonte só.
 */
export function kycSituationOf(
  local: LocalKycFacts,
  state: ProviderKycState,
): KycSituation {
  const submitted = latest(local.createdAt, local.lastResubmittedAt);
  const base: KycSituation = {
    ...notStartedSituation(local.country),
    provider: local.provider,
    submittedAt: submitted.toISOString(),
  };

  // Um cadastro refeito depois da resposta volta a ser só "enviado".
  const answeredLocally =
    local.rfiAnsweredAt && local.rfiAnsweredAt > submitted
      ? local.rfiAnsweredAt
      : null;

  // O recusado vem antes do envio pela metade: ele também pode estar sem a
  // conta ou sem a carteira.
  if (state.status === 'rejected') {
    const rejection = state.rejection ?? { type: 'redo' };
    return {
      ...base,
      status: 'rejected',
      rejection,
      canResubmit: rejection.type !== 'final',
    };
  }

  const missing: KycMissingItem[] = [];
  if (!local.hasPayoutAccount) missing.push('payout_account');
  if (!local.hasWallet) missing.push('wallet');
  if (missing.length > 0) return { ...base, status: 'incomplete', missing };

  if (state.status === 'approved') return { ...base, status: 'approved' };

  if (state.status === 'info_requested') {
    const request = state.infoRequest;
    // Respondido: pelo provedor (outro aparelho, painel) ou pelo app, e o
    // provedor ainda sem a situação nova. Um pedido aberto depois da resposta
    // é outro pedido.
    const answered =
      !!request?.answered ||
      (!!answeredLocally &&
        (!request?.open ||
          (!!request.createdAt && answeredLocally > request.createdAt)));
    if (answered) {
      const at = answeredLocally ?? request?.answeredAt ?? null;
      return {
        ...base,
        status: 'in_review',
        answeredAt: at ? at.toISOString() : null,
      };
    }
    return {
      ...base,
      status: 'info_requested',
      infoRequest: {
        deadline: request?.deadline ? request.deadline.toISOString() : null,
        paused: request?.paused ?? true,
      },
    };
  }

  return {
    ...base,
    status: 'in_review',
    answeredAt: answeredLocally ? answeredLocally.toISOString() : null,
  };
}

function latest(a: Date, b: Date | null): Date {
  return b && b > a ? b : a;
}
