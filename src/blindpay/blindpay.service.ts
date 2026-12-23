import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import FormData from 'form-data';
import { mapBlindPayError } from './blindpay.errors';
import {
  completeWalletDeclaration,
  declarationRequired,
  matchingRemoteWallet,
} from './wallet-compliance';
import {
  BlindPayAnalyzeResult,
  BlindPayAnalyzeType,
  BlindPayBankAccount,
  BlindPayBlockchainWallet,
  BlindPayPayin,
  BlindPayPayinQuote,
  BlindPayPayout,
  BlindPayPayoutQuote,
  BlindPayPresignResult,
  BlindPayReceiver,
  BlindPayRfi,
  BlindPayRfiResponseBody,
  CreateBankAccountParams,
  CreateBlockchainWalletParams,
  CreatePayinParams,
  CreatePayinQuoteParams,
  CreatePayoutQuoteParams,
  CreatePayoutStellarParams,
  CreateReceiverParams,
  StellarDelegationResult,
  WalletDeclaration,
} from './dto/blindpay.dto';

/** Itens por página nas listagens (a BlindPay aceita 10, 50, 100, 200...). */
const LIST_LIMIT = 100;

function getErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  if (typeof error !== 'object' || error === null || !('message' in error)) {
    return undefined;
  }

  return typeof error.message === 'string' ? error.message : undefined;
}

@Injectable()
export class BlindPayService implements OnModuleInit {
  private readonly logger = new Logger(BlindPayService.name);
  private http: AxiosInstance;
  private instanceId: string;

  constructor(private readonly config: ConfigService) {}

  onModuleInit() {
    const apiKey = this.config.getOrThrow<string>('BLINDPAY_API_KEY');
    const baseUrl = this.config.get<string>(
      'BLINDPAY_BASE_URL',
      'https://api.blindpay.com',
    );
    this.instanceId = this.config.getOrThrow<string>('BLINDPAY_INSTANCE_ID');

    this.http = axios.create({
      baseURL: `${baseUrl}/v1`,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 15_000,
    });

    // Método e rota apenas, como o cliente da Etherfuse já faz: o corpo destas
    // chamadas carrega dados pessoais de KYC, e o log vai para o stdout do
    // container, de onde é coletado e indexado.
    this.http.interceptors.request.use((config) => {
      this.logger.debug(
        `BlindPay → ${config.method?.toUpperCase()} ${config.url}`,
      );
      return config;
    });

    this.logger.log(
      `BlindPay client initialized (instance: ${this.instanceId})`,
    );
  }

  // ─── File Upload ───────────────────────────────────────────────────────────

  /**
   * Upload a file to BlindPay and return the hosted URL.
   * bucket: 'onboarding' for KYC documents (selfie, ID docs)
   */
  async uploadFile(
    fileBuffer: Buffer,
    originalName: string,
    mimeType: string,
    bucket: 'avatar' | 'onboarding' | 'limit_increase' = 'onboarding',
  ): Promise<string> {
    try {
      const form = new FormData();
      form.append('file', fileBuffer, {
        filename: originalName,
        contentType: mimeType,
      });
      form.append('bucket', bucket);

      const apiKey = this.config.getOrThrow<string>('BLINDPAY_API_KEY');
      const baseUrl = this.config.get<string>(
        'BLINDPAY_BASE_URL',
        'https://api.blindpay.com',
      );

      const { data } = await axios.post<{ file_url: string }>(
        `${baseUrl}/v1/upload?instance_id=${this.instanceId}`,
        form,
        {
          headers: {
            ...form.getHeaders(),
            Authorization: `Bearer ${apiKey}`,
          },
          timeout: 30_000,
        },
      );
      return data.file_url;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  /**
   * Pré-análise de um arquivo do cadastro, antes do envio. Devolve só um nível
   * (alto, médio, baixo) e uma frase em inglês. No sandbox, sempre "high".
   */
  async analyzeFile(
    fileBuffer: Buffer,
    originalName: string,
    mimeType: string,
    type: BlindPayAnalyzeType,
  ): Promise<BlindPayAnalyzeResult> {
    try {
      const form = new FormData();
      form.append('type', type);
      form.append('file', fileBuffer, {
        filename: originalName,
        contentType: mimeType,
      });

      const apiKey = this.config.getOrThrow<string>('BLINDPAY_API_KEY');
      const baseUrl = this.config.get<string>(
        'BLINDPAY_BASE_URL',
        'https://api.blindpay.com',
      );

      const { data } = await axios.post<BlindPayAnalyzeResult>(
        `${baseUrl}/v1/upload/analyze?instance_id=${this.instanceId}`,
        form,
        {
          headers: {
            ...form.getHeaders(),
            Authorization: `Bearer ${apiKey}`,
          },
          timeout: 30_000,
        },
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  /**
   * Link temporário (1 hora, fixo) para abrir um arquivo já enviado. Os
   * arquivos ficam num depósito privado: sem o link, não abrem.
   */
  async presignFile(fileUrl: string): Promise<BlindPayPresignResult> {
    try {
      const { data } = await this.http.post<BlindPayPresignResult>(
        '/presign',
        { file_url: fileUrl },
        { params: { instance_id: this.instanceId } },
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Terms of Service ──────────────────────────────────────────────────────

  /**
   * Initiate a Terms of Service session.
   * Returns a URL the end-user must visit to accept the ToS.
   * After acceptance, BlindPay redirects to redirectUrl with ?tos_id=to_...
   */
  async initiateTos(
    idempotencyKey: string,
    redirectUrl?: string,
  ): Promise<string> {
    try {
      const body: Record<string, string> = { idempotency_key: idempotencyKey };
      if (redirectUrl) body.redirect_url = redirectUrl;

      const { data } = await this.http.post<{ url: string }>(
        `/e/instances/${this.instanceId}/tos`,
        body,
      );
      return data.url;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Receivers (Customers) ─────────────────────────────────────────────────
  // A BlindPay renomeou o recurso "receivers" para "customers" na API. O
  // caminho antigo `/receivers/...` agora responde 301 para `/customers/...`
  // e, ao seguir o redirect, o axios perde o header Authorization (resultando
  // em "missing_jwt"). Todos os endpoints usam `/customers/{id}/...` — o ID é
  // o mesmo (formato re_...).

  async createReceiver(
    params: CreateReceiverParams,
  ): Promise<BlindPayReceiver> {
    try {
      const { data } = await this.http.post<BlindPayReceiver>(
        `/instances/${this.instanceId}/customers`,
        params,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  async getReceiver(receiverId: string): Promise<BlindPayReceiver> {
    try {
      const { data } = await this.http.get<BlindPayReceiver>(
        `/instances/${this.instanceId}/customers/${receiverId}`,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  /**
   * Deletes the customer at BlindPay. Used by the account-deletion saga.
   *
   * 404 counts as success: the customer is already gone, which is the state we
   * were asking for. Treating it as an error would make the cleanup job retry
   * forever over something already done.
   *
   * A BlindPay não devolve 404 para um cliente já apagado: o sandbox respondeu
   * 500 ao segundo DELETE, e 400 `CUSTOMERS_NOT_FOUND` à consulta (08/12/2026).
   * Com um cadastro por país, o vigia repete a exclusão
   * de todos quando um falha. Por isso, antes de dar erro, a consulta confirma
   * se o cliente ainda existe.
   *
   * Deleting the customer is not the same as BlindPay erasing the KYC records —
   * they are a regulated provider with their own retention. That is declared to
   * the user on the consent screen.
   */
  async deleteCustomer(receiverId: string): Promise<void> {
    try {
      await this.http.delete(
        `/instances/${this.instanceId}/customers/${receiverId}`,
      );
      this.logger.log(`BlindPay customer ${receiverId} deleted`);
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 404) {
        this.logger.log(
          `BlindPay customer ${receiverId} already absent, treating as deleted`,
        );
        return;
      }
      if (await this.customerGone(receiverId)) {
        this.logger.log(
          `BlindPay customer ${receiverId} not found after a failed delete, treating as deleted`,
        );
        return;
      }
      mapBlindPayError(err);
    }
  }

  /** Só `true` quando a BlindPay diz que o cliente não existe. */
  private async customerGone(receiverId: string): Promise<boolean> {
    try {
      await this.http.get(
        `/instances/${this.instanceId}/customers/${receiverId}`,
      );
      return false;
    } catch (err) {
      if (!axios.isAxiosError(err)) return false;
      const code = (err.response?.data as { code?: unknown } | undefined)?.code;
      return err.response?.status === 404 || code === 'CUSTOMERS_NOT_FOUND';
    }
  }

  // ─── RFI (Request for Information) ─────────────────────────────────────────
  // Só existe um RFI aberto por customer, então não há id de RFI na URL.

  /** RFI aberto do customer, ou `null` quando não há nenhum (a API devolve 404). */
  async getRfi(receiverId: string): Promise<BlindPayRfi | null> {
    try {
      const { data } = await this.http.get<BlindPayRfi>(
        `/instances/${this.instanceId}/customers/${receiverId}/rfi`,
      );
      return data;
    } catch (err) {
      // 404 aqui significa "sem RFI pendente", que é um estado normal — não é erro.
      if (axios.isAxiosError(err) && err.response?.status === 404) {
        return null;
      }
      mapBlindPayError(err);
    }
  }

  /**
   * Responde o RFI aberto. O envio é single-shot: todos os campos obrigatórios
   * precisam ir juntos, não existe salvamento parcial. Em caso de sucesso a
   * BlindPay devolve o customer para `verifying` (ou direto para `approved`,
   * quando ele estava em `approved_rfi`).
   */
  async submitRfi(
    receiverId: string,
    body: BlindPayRfiResponseBody,
  ): Promise<{ success: boolean; reason?: string }> {
    try {
      const { data } = await this.http.post<{
        success: boolean;
        reason?: string;
      }>(`/instances/${this.instanceId}/customers/${receiverId}/rfi`, body);
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Bank Accounts ──────────────────────────────────────────────────────────

  async createBankAccount(
    receiverId: string,
    params: CreateBankAccountParams,
  ): Promise<BlindPayBankAccount> {
    try {
      const { data } = await this.http.post<BlindPayBankAccount>(
        `/instances/${this.instanceId}/customers/${receiverId}/bank-accounts`,
        params,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  async listBankAccounts(receiverId: string): Promise<BlindPayBankAccount[]> {
    try {
      const { data } = await this.http.get<BlindPayBankAccount[]>(
        `/instances/${this.instanceId}/customers/${receiverId}/bank-accounts`,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Blockchain Wallets ────────────────────────────────────────────────────

  async createBlockchainWallet(
    receiverId: string,
    params: CreateBlockchainWalletParams,
  ): Promise<BlindPayBlockchainWallet> {
    try {
      const isStellar =
        params.network === 'stellar' || params.network === 'stellar_testnet';

      // Stellar networks require is_account_abstraction=true and address directly.
      // EVM networks require signature-based registration (signature_tx_hash).
      const body: Record<string, unknown> = {
        name: params.name,
        network: params.network,
        is_account_abstraction: isStellar ? true : false,
        // Do not declare custody merely because an older app omitted these fields.
        ...(params.is_self_custody !== undefined && {
          is_self_custody: params.is_self_custody,
        }),
        ...(params.owner_type && { owner_type: params.owner_type }),
        ...(params.payin_purpose && { payin_purpose: params.payin_purpose }),
        ...(params.payout_purpose && { payout_purpose: params.payout_purpose }),
        ...(params.psav && { psav: params.psav }),
        ...(params.exchange_name && { exchange_name: params.exchange_name }),
        ...(params.country && { country: params.country }),
        ...(params.holder_type && { holder_type: params.holder_type }),
        ...(params.holder_relationship && {
          holder_relationship: params.holder_relationship,
        }),
      };
      if (params.address) body.address = params.address;

      const { data } = await this.http.post<BlindPayBlockchainWallet>(
        `/instances/${this.instanceId}/customers/${receiverId}/blockchain-wallets`,
        body,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  async updateBlockchainWalletDeclaration(
    customerId: string,
    walletId: string,
    declaration: WalletDeclaration,
  ): Promise<BlindPayBlockchainWallet> {
    try {
      const { data } = await this.http.patch<BlindPayBlockchainWallet>(
        `/instances/${this.instanceId}/customers/${customerId}/blockchain-wallets/${walletId}`,
        declaration,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  async findExternalWallet(
    customerId: string,
    address: string,
    network: string,
    walletId?: string,
  ) {
    return matchingRemoteWallet(
      await this.listBlockchainWallets(customerId),
      customerId,
      address,
      network,
      walletId,
    );
  }

  async assertWalletDeclaration(
    customerId: string,
    address: string,
    network: string,
    walletId?: string,
  ): Promise<void> {
    if (
      !completeWalletDeclaration(
        await this.findExternalWallet(customerId, address, network, walletId),
      )
    ) {
      throw declarationRequired();
    }
  }

  async createAssetTrustline(walletAddress: string): Promise<string | null> {
    try {
      const { data } = await this.http.post<{ success: boolean; xdr?: string }>(
        `/instances/${this.instanceId}/create-asset-trustline`,
        { address: walletAddress },
      );
      return data.xdr ?? null;
    } catch (err) {
      // Non-fatal: trustline may already exist or not be needed
      this.logger.warn(
        `create-asset-trustline failed for ${walletAddress}: ${getErrorMessage(err)}`,
      );
      return null;
    }
  }

  // ─── Testnet only ──────────────────────────────────────────────────────────

  /**
   * TESTNET ONLY — simulates USDB delivery to a Stellar wallet.
   * BlindPay's dev environment does not auto-complete the on-ramp
   * tracking_complete step; this call replaces that behaviour so we can
   * observe the balance arriving in the wallet during development.
   * Remove / disable for mainnet.
   */
  async mintUsdbStellar(address: string, amount: string): Promise<void> {
    try {
      await this.http.post(`/instances/${this.instanceId}/mint-usdb-stellar`, {
        address,
        amount,
      });
      this.logger.debug(`[TESTNET] Minted ${amount} USDB to ${address}`);
    } catch (err) {
      this.logger.warn(
        `[TESTNET] mint-usdb-stellar failed: ${getErrorMessage(err)}`,
      );
    }
  }

  async listBlockchainWallets(
    receiverId: string,
  ): Promise<BlindPayBlockchainWallet[]> {
    try {
      const { data } = await this.http.get<BlindPayBlockchainWallet[]>(
        `/instances/${this.instanceId}/customers/${receiverId}/blockchain-wallets`,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Payout Quotes ─────────────────────────────────────────────────────────

  async createPayoutQuote(
    params: CreatePayoutQuoteParams,
  ): Promise<BlindPayPayoutQuote> {
    try {
      const { data } = await this.http.post<BlindPayPayoutQuote>(
        `/instances/${this.instanceId}/quotes`,
        params,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Stellar Delegation ────────────────────────────────────────────────────

  async prepareStellarDelegation(
    quoteId: string,
    senderWalletAddress: string,
  ): Promise<StellarDelegationResult> {
    try {
      const { data } = await this.http.post<StellarDelegationResult>(
        `/instances/${this.instanceId}/payouts/stellar/authorize`,
        { quote_id: quoteId, sender_wallet_address: senderWalletAddress },
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Payouts ───────────────────────────────────────────────────────────────

  async createPayoutStellar(
    params: CreatePayoutStellarParams,
  ): Promise<BlindPayPayout> {
    try {
      const { data } = await this.http.post<BlindPayPayout>(
        `/instances/${this.instanceId}/payouts/stellar`,
        params,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  async getPayout(payoutId: string): Promise<BlindPayPayout> {
    try {
      const { data } = await this.http.get<BlindPayPayout>(
        `/instances/${this.instanceId}/payouts/${payoutId}`,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  /**
   * Saques de um cliente, do mais novo ao mais antigo (uma página). A
   * BlindPay filtra por cliente, não por cotação.
   */
  async listPayouts(customerId: string): Promise<BlindPayPayout[]> {
    try {
      const { data } = await this.http.get<{ data?: BlindPayPayout[] }>(
        `/instances/${this.instanceId}/payouts`,
        { params: { customer_id: customerId, limit: LIST_LIMIT } },
      );
      return data.data ?? [];
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Payin Quotes ──────────────────────────────────────────────────────────

  async createPayinQuote(
    params: CreatePayinQuoteParams,
  ): Promise<BlindPayPayinQuote> {
    try {
      const { data } = await this.http.post<BlindPayPayinQuote>(
        `/instances/${this.instanceId}/payin-quotes`,
        params,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  // ─── Payins ────────────────────────────────────────────────────────────────

  async createPayinStellar(params: CreatePayinParams): Promise<BlindPayPayin> {
    try {
      const { data } = await this.http.post<BlindPayPayin>(
        `/instances/${this.instanceId}/payins/evm`,
        params,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  async getPayin(payinId: string): Promise<BlindPayPayin> {
    try {
      const { data } = await this.http.get<BlindPayPayin>(
        `/instances/${this.instanceId}/payins/${payinId}`,
      );
      return data;
    } catch (err) {
      mapBlindPayError(err);
    }
  }

  /** Depósitos de um cliente, do mais novo ao mais antigo (uma página). */
  async listPayins(customerId: string): Promise<BlindPayPayin[]> {
    try {
      const { data } = await this.http.get<{ data?: BlindPayPayin[] }>(
        `/instances/${this.instanceId}/payins`,
        { params: { customer_id: customerId, limit: LIST_LIMIT } },
      );
      return data.data ?? [];
    } catch (err) {
      mapBlindPayError(err);
    }
  }
}
