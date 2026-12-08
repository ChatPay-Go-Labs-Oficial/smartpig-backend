import type { RampProvider } from '../ramp-capabilities.service';
import type { KycFileItem } from '../kyc-files';
import type { ProviderKycState } from '../kyc-situation';

export interface KycFileLink {
  url: string;
  expiresAt: string;
}

/**
 * O que um provedor de cadastro faz (peça 1c). A BlindPay é a primeira; a
 * Etherfuse entra no México pela mesma porta (peça 1d). `R` é o cadastro como
 * o banco guarda para esse provedor.
 *
 * Criar, reenviar e responder ao pedido de informação seguem nas rotas de
 * hoje, que já servem aos 4 países.
 */
export interface KycProviderAdapter<R> {
  readonly id: RampProvider;

  /**
   * A situação no provedor, consultada na hora e já traduzida. O que mudou
   * fica guardado e a pessoa é avisada, como na rota de hoje.
   */
  getState(receiver: R): Promise<ProviderKycState>;

  /** A última situação guardada no banco, sem consultar o provedor. */
  storedState(receiver: R): ProviderKycState;

  /**
   * O pedido de informação aberto, no formato que o app já lê; `null` sem
   * pedido.
   */
  getInfoRequest(receiver: R): Promise<unknown>;

  /** Link temporário (1 hora) para um arquivo do próprio cadastro. */
  fileLink(receiver: R, item: KycFileItem): Promise<KycFileLink>;
}
