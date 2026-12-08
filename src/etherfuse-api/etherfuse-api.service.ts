import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { type AxiosInstance } from 'axios';
import FormData from 'form-data';
import { toEtherfuseError } from './etherfuse-api.errors';
import type {
  EtherfuseCreateOrganization,
  EtherfuseCreatePaymentAccount,
  EtherfuseCreateQuote,
  EtherfuseDocumentsUpload,
  EtherfuseKyc,
  EtherfuseOccupation,
  EtherfuseOrder,
  EtherfusePaymentAccount,
  EtherfuseQuote,
  EtherfuseSubmitVerification,
  EtherfuseSupportedAsset,
  EtherfuseWebhookEventType,
  EtherfuseWebhookSubscription,
} from './etherfuse-api.types';

/**
 * Cliente da API nova da Etherfuse (v2). Código novo, separado do protótipo
 * (`src/etherfuse`), que usa a API antiga, desligada em 17/01/2027 (DT-31).
 *
 * A chave vai crua no cabeçalho `Authorization`, sem "Bearer". Sem a chave, o
 * backend sobe normalmente e as chamadas recusam: a rota da Etherfuse começa
 * desligada na configuração (2b).
 */
@Injectable()
export class EtherfuseApiService {
  private readonly logger = new Logger(EtherfuseApiService.name);
  private client: AxiosInstance | null = null;

  constructor(private readonly config: ConfigService) {}

  get baseUrl(): string {
    return (
      this.config.get<string>('ETHERFUSE_BASE_URL') ??
      'https://api.sand.etherfuse.com'
    ).replace(/\/+$/, '');
  }

  /** Sandbox: a base da API é a de teste. */
  get isSandbox(): boolean {
    return /\.sand\.|sandbox/.test(this.baseUrl);
  }

  isConfigured(): boolean {
    return !!this.config.get<string>('ETHERFUSE_API_KEY');
  }

  // ─── Cadastro ───────────────────────────────────────────────────────────────

  async createOrganization(body: EtherfuseCreateOrganization): Promise<void> {
    await this.request('post', '/organization', body);
  }

  async submitVerification(
    orgId: string,
    body: EtherfuseSubmitVerification,
  ): Promise<void> {
    await this.request('post', `/organization/${orgId}/verification`, body);
  }

  /**
   * Documento (frente e verso juntos, no mesmo envio) e comprovante de
   * endereço. JPEG, PNG ou PDF, até 10 MB cada.
   */
  async uploadDocuments(
    orgId: string,
    upload: EtherfuseDocumentsUpload,
  ): Promise<void> {
    const form = new FormData();
    if (upload.idType) form.append('id_type', upload.idType);
    for (const [field, file] of [
      ['id_front', upload.idFront],
      ['id_back', upload.idBack],
      ['proof_of_address', upload.proofOfAddress],
    ] as const) {
      if (file) {
        form.append(field, file.buffer, {
          filename: file.filename,
          contentType: file.contentType,
        });
      }
    }
    if (upload.proofOfAddress && upload.proofOfAddressType) {
      form.append('proof_of_address_type', upload.proofOfAddressType);
    }
    await this.request(
      'post',
      `/organization/${orgId}/verification/documents`,
      form,
      { headers: form.getHeaders(), timeout: 60_000 },
    );
  }

  async submitOccupation(
    orgId: string,
    occupation: { code: string; jobTitle: string },
  ): Promise<void> {
    await this.request(
      'post',
      `/organization/${orgId}/verification/questionnaire`,
      {
        type: 'occupation',
        jobTitle: occupation.jobTitle.slice(0, 255),
        industry: occupation.code,
      },
    );
  }

  getKyc(orgId: string): Promise<EtherfuseKyc> {
    return this.request('get', `/organization/${orgId}/kyc`, undefined, {
      params: { requirements: true },
    });
  }

  async listOccupations(): Promise<EtherfuseOccupation[]> {
    const data = await this.request<{ occupations?: EtherfuseOccupation[] }>(
      'get',
      '/verification/occupations',
    );
    return data.occupations ?? [];
  }

  // ─── Contas ─────────────────────────────────────────────────────────────────

  /** Registrar a mesma conta de novo devolve a que já existe. */
  registerPaymentAccount(
    orgId: string,
    body: EtherfuseCreatePaymentAccount,
  ): Promise<EtherfusePaymentAccount> {
    return this.request('post', `/organization/${orgId}/payment_account`, body);
  }

  getPaymentAccount(
    orgId: string,
    accountId: string,
  ): Promise<EtherfusePaymentAccount> {
    return this.request(
      'get',
      `/organization/${orgId}/payment_account/${accountId}`,
    );
  }

  async supportedAssets(chain: string): Promise<EtherfuseSupportedAsset[]> {
    const data = await this.request<{ tokens?: EtherfuseSupportedAsset[] }>(
      'get',
      '/supported_assets',
      undefined,
      { params: { chain } },
    );
    return data.tokens ?? [];
  }

  // ─── Cotação e pedido ───────────────────────────────────────────────────────

  createQuote(
    orgId: string,
    body: EtherfuseCreateQuote,
  ): Promise<EtherfuseQuote> {
    return this.request('post', `/organization/${orgId}/quote`, body);
  }

  /** O pedido nasce com o id da cotação; repetir devolve o mesmo pedido. */
  createOrder(orgId: string, quoteId: string): Promise<EtherfuseOrder> {
    return this.request('post', `/organization/${orgId}/order`, { quoteId });
  }

  getOrder(orgId: string, orderId: string): Promise<EtherfuseOrder> {
    return this.request('get', `/organization/${orgId}/order/${orderId}`);
  }

  // ─── Sandbox e configuração (scripts) ───────────────────────────────────────

  /** Só no sandbox: simula o pagamento SPEI da pessoa. */
  async simulateFiatReceived(
    orgId: string,
    orderId: string,
    amount: string,
  ): Promise<void> {
    if (!this.isSandbox) {
      throw new Error('Pagamento simulado só existe no sandbox');
    }
    await this.request(
      'post',
      `/organization/${orgId}/order/${orderId}/fiat_received`,
      { amount },
    );
  }

  createWebhookSubscription(
    url: string,
    eventType: EtherfuseWebhookEventType,
  ): Promise<EtherfuseWebhookSubscription> {
    return this.request('post', '/webhook_subscription', { url, eventType });
  }

  async listWebhookSubscriptions(): Promise<EtherfuseWebhookSubscription[]> {
    const data = await this.request<
      | { items?: EtherfuseWebhookSubscription[] }
      | EtherfuseWebhookSubscription[]
    >('get', '/webhook_subscriptions');
    return Array.isArray(data) ? data : (data.items ?? []);
  }

  async deleteWebhookSubscription(id: string): Promise<void> {
    await this.request('delete', `/webhook_subscription/${id}`);
  }

  // ─── HTTP ───────────────────────────────────────────────────────────────────

  private http(): AxiosInstance {
    if (this.client) return this.client;
    const apiKey = this.config.get<string>('ETHERFUSE_API_KEY');
    if (!apiKey) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'RAMP_PROVIDER_UNAVAILABLE',
        message: 'O serviço de pagamento não está configurado.',
      });
    }
    this.client = axios.create({
      baseURL: this.baseUrl,
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      timeout: 20_000,
    });
    return this.client;
  }

  /** No log, só método, rota e status: o corpo traz dados do cadastro. */
  private async request<T = unknown>(
    method: 'get' | 'post' | 'delete',
    path: string,
    body?: unknown,
    options: {
      params?: Record<string, unknown>;
      headers?: Record<string, string>;
      timeout?: number;
    } = {},
  ): Promise<T> {
    const http = this.http();
    try {
      const { data } = await http.request<T>({
        method,
        url: path,
        data: body,
        params: options.params,
        headers: options.headers,
        timeout: options.timeout,
      });
      return data;
    } catch (err) {
      const error = toEtherfuseError(err);
      this.logger.warn(
        `${method.toUpperCase()} ${redact(path)} → ${error.status} ${error.slug}`,
      );
      throw error;
    }
  }
}

/** Ids fora do log: viram `:id`. */
function redact(path: string): string {
  return path.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    ':id',
  );
}
