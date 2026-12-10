import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BlindPayKycStatus,
  Prisma,
  type EtherfuseAccount,
} from '@prisma/client';
import axios from 'axios';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../infra/prisma/prisma.service';
import { BlindPayService } from '../blindpay/blindpay.service';
import type { BlindPayReceiver as BlindPayCustomer } from '../blindpay/dto/blindpay.dto';
import { EtherfuseApiService } from '../etherfuse-api/etherfuse-api.service';
import { EtherfuseApiError } from '../etherfuse-api/etherfuse-api.errors';
import type {
  EtherfuseAddressProofType,
  EtherfuseIdType,
  EtherfuseKyc,
  EtherfuseOccupation,
  EtherfusePaymentAccount,
  EtherfuseUploadFile,
} from '../etherfuse-api/etherfuse-api.types';
import {
  launchJwks,
  signLaunchToken,
} from '../etherfuse-api/etherfuse-launch-token';
import {
  alpha3,
  etherfuseSituation,
  itemsToSend,
  normalizePersonName,
  normalizeRfc,
  satName,
  sendAddressProofWithDocument,
  sentMarks,
  splitName,
  type EtherfuseSendItem,
  type SentMarks,
} from './etherfuse-kyc-rules';
import type { KycSituation } from './kyc-situation';
import { isRouteAvailable } from './ramp-capabilities.service';
import type { EtherfuseKycSubmitDto } from './dto/etherfuse-kyc.dto';

const APPROVED_KYC: ReadonlySet<BlindPayKycStatus> = new Set([
  BlindPayKycStatus.APPROVED,
  BlindPayKycStatus.APPROVED_RFI,
]);

/** O endereço da tela da selfie vale 2 minutos e uma vez só. */
const LAUNCH_TICKET_TTL_MS = 2 * 60_000;
/** Cada envio pode abrir a etapa seguinte: até 3 rodadas por avanço. */
const MAX_ROUNDS = 3;
/** Profissões da Etherfuse: a lista muda pouco. */
const OCCUPATIONS_TTL_MS = 6 * 60 * 60_000;

const BASE_INCLUDE = {
  bankAccounts: { orderBy: { createdAt: 'desc' } },
  blockchainWallets: { orderBy: { createdAt: 'desc' } },
} satisfies Prisma.BlindPayReceiverInclude;

type BaseReceiver = Prisma.BlindPayReceiverGetPayload<{
  include: typeof BASE_INCLUDE;
}>;

/**
 * Cadastro da Etherfuse no México (só quando a pessoa precisa),
 * feito sobre o cadastro do México já aprovado na BlindPay. A pessoa dá só o
 * que falta (RFC, profissão, comprovante de endereço) e faz a selfie na tela
 * da Etherfuse; o resto vai por trás, do cadastro do México, quando a
 * Etherfuse pede. A CLABE e a carteira são registradas na Etherfuse.
 */
@Injectable()
export class EtherfuseKycService {
  private readonly logger = new Logger(EtherfuseKycService.name);
  /** Um avanço por cadastro de cada vez (aviso e consulta chegam juntos). */
  private readonly running = new Map<string, Promise<EtherfuseAccount>>();
  private occupations: { at: number; list: EtherfuseOccupation[] } | null =
    null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly etherfuse: EtherfuseApiService,
    private readonly blindpay: BlindPayService,
    private readonly config: ConfigService,
  ) {}

  // ─── Situação ───────────────────────────────────────────────────────────────

  /** Consulta a Etherfuse, manda o que ela pedir e devolve a situação. */
  async getSituation(userId: string): Promise<KycSituation> {
    let account = await this.findAccount(userId);
    if (account) {
      try {
        account = await this.advance(account);
      } catch (err) {
        // Sem a Etherfuse, vale a última situação guardada.
        this.logger.warn(`Cadastro Etherfuse ${account.id}: ${message(err)}`);
      }
    }
    return etherfuseSituation(account);
  }

  storedSituation(account: EtherfuseAccount | null): KycSituation {
    return etherfuseSituation(account);
  }

  findAccount(userId: string): Promise<EtherfuseAccount | null> {
    return this.prisma.etherfuseAccount.findUnique({ where: { userId } });
  }

  /**
   * O cadastro pronto para depósito e saque: aprovado, com a carteira e a
   * CLABE registradas e prontas. Se ainda não estiver, avança uma vez (o
   * aviso pode não ter chegado).
   */
  async readyAccount(userId: string): Promise<ReadyEtherfuseAccount> {
    let account = await this.findAccount(userId);
    if (account && !isOrderReady(account)) {
      try {
        account = await this.advance(account);
      } catch (err) {
        this.logger.warn(`Cadastro Etherfuse ${account.id}: ${message(err)}`);
      }
    }
    if (!account || !isOrderReady(account)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'RAMP_KYC_REQUIRED',
        message: 'O cadastro precisa estar aprovado.',
      });
    }
    return account;
  }

  // ─── Envio e reenvio ────────────────────────────────────────────────────────

  /**
   * RFC, profissão e comprovante (no primeiro envio, os três). No reenvio, só
   * o que a Etherfuse pediu para corrigir, inclusive um documento novo e o
   * nome. O que mudou volta a ser mandado.
   */
  async submit(
    userId: string,
    dto: EtherfuseKycSubmitDto,
  ): Promise<KycSituation> {
    await this.approvedBase(userId);
    const existing = await this.findAccount(userId);
    if (existing?.status === 'approved') {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_KYC_ALREADY_APPROVED',
        message: 'O cadastro já está aprovado.',
      });
    }
    if (!existing) await this.assertOnboardingOpen(userId);

    const data: Prisma.EtherfuseAccountUpdateInput = {};
    const resend: EtherfuseSendItem[] = [];
    const fields: Record<string, string> = {};

    if (dto.firstName != null || dto.lastName != null) {
      // O nome corrigido vale só na Etherfuse; o cadastro da BlindPay fica.
      const firstName = normalizePersonName(dto.firstName ?? '');
      const lastName = normalizePersonName(dto.lastName ?? '');
      if (!existing || !sentMarks(existing).personalData) {
        fields.firstName = 'O nome só se corrige no reenvio.';
      } else if (!firstName || !lastName) {
        if (!firstName) fields.firstName = 'Nome inválido.';
        if (!lastName) fields.lastName = 'Sobrenomes inválidos.';
      } else if (
        firstName !== existing.firstName ||
        lastName !== existing.lastName
      ) {
        data.firstName = firstName;
        data.lastName = lastName;
        resend.push('personalData');
      }
    }
    if (dto.taxId != null) {
      const rfc = normalizeRfc(dto.taxId);
      if (!rfc) fields.taxId = 'RFC inválido.';
      else if (rfc !== existing?.taxId) {
        data.taxId = rfc;
        resend.push('personalData');
      }
    }
    if (dto.occupationCode != null) {
      const occupation = (await this.listOccupations()).find(
        (o) => o.code === dto.occupationCode,
      );
      if (!occupation) fields.occupationCode = 'Profissão fora da lista.';
      else if (occupation.code !== existing?.occupationCode) {
        data.occupationCode = occupation.code;
        data.occupationLabel = occupation.label;
        resend.push('occupation');
      }
    }
    if (dto.addressProof) {
      data.addressProofUrl = dto.addressProof.url;
      data.addressProofType = dto.addressProof.type;
      resend.push('proofOfAddress');
    }
    if (dto.document) {
      data.documentType = dto.document.type;
      data.documentFrontUrl = dto.document.frontUrl;
      data.documentBackUrl = dto.document.backUrl ?? null;
      resend.push('identityDocument');
    }

    const merged = { ...existing, ...data } as Partial<EtherfuseAccount>;
    if (!merged.taxId) fields.taxId ??= 'Informe o RFC.';
    if (!merged.occupationCode) {
      fields.occupationCode ??= 'Escolha a profissão.';
    }
    if (!merged.addressProofUrl) {
      fields.addressProof = 'Envie o comprovante de endereço.';
    }
    if (Object.keys(fields).length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Revise os dados do cadastro.',
        fields,
      });
    }

    let account =
      existing ??
      (await this.prisma.etherfuseAccount
        .create({ data: { userId, organizationId: randomUUID() } })
        .catch(async (err) => {
          // Dois toques ao mesmo tempo: vale o que chegou primeiro.
          const again = await this.findAccount(userId);
          if (again) return again;
          throw err;
        }));
    const sent = sentMarks(account);
    for (const item of resend) delete sent[item];
    account = await this.prisma.etherfuseAccount.update({
      where: { id: account.id },
      data: {
        ...data,
        sent,
        submittedAt: new Date(),
      },
    });

    try {
      account = await this.advance(account);
    } catch (err) {
      if (err instanceof EtherfuseApiError && !err.transient) {
        this.logger.warn(`Cadastro Etherfuse ${account.id}: ${err.message}`);
        throw new BadRequestException({
          statusCode: 400,
          code: 'RAMP_PROVIDER_REJECTED',
          message: 'O serviço de pagamento recusou o cadastro.',
        });
      }
      // Fora do ar: os dados ficam guardados e vão na próxima consulta.
      this.logger.warn(`Cadastro Etherfuse ${account.id}: ${message(err)}`);
    }
    return etherfuseSituation(account);
  }

  /** As profissões da Etherfuse: o código e o nome em inglês. */
  async listOccupations(): Promise<EtherfuseOccupation[]> {
    if (
      this.occupations &&
      Date.now() - this.occupations.at < OCCUPATIONS_TTL_MS
    ) {
      return this.occupations.list;
    }
    const list = await this.etherfuse.listOccupations();
    this.occupations = { at: Date.now(), list };
    return list;
  }

  // ─── Etapas ─────────────────────────────────────────────────────────────────

  /**
   * Cria o cliente (uma vez), lê o que a Etherfuse pede, manda o que o
   * backend tem e registra as contas. Chamado no envio, na consulta e no
   * aviso de cadastro.
   */
  advance(account: EtherfuseAccount): Promise<EtherfuseAccount> {
    const current = this.running.get(account.id);
    if (current) return current;
    const run = this.runAdvance(account).finally(() =>
      this.running.delete(account.id),
    );
    this.running.set(account.id, run);
    return run;
  }

  private async runAdvance(start: EtherfuseAccount): Promise<EtherfuseAccount> {
    let account = start;
    const base = await this.approvedBase(account.userId);
    const sent = sentMarks(account);

    if (!sent.organization) {
      await this.createOrganization(account, base);
      sent.organization = new Date().toISOString();
      account = await this.saveSent(account, sent);
    }

    let kyc = await this.etherfuse.getKyc(account.organizationId);
    let customer: BlindPayCustomer | null = null;
    const loadCustomer = async () =>
      (customer ??= await this.blindpay.getReceiver(base.blindpayReceiverId));

    for (let round = 0; round < MAX_ROUNDS; round++) {
      let progressed = false;
      for (const item of itemsToSend(kyc, sent)) {
        // O comprovante pode ter ido junto com o documento nesta rodada.
        if (sent[item]) continue;
        switch (item) {
          case 'personalData': {
            if (!account.taxId) continue;
            const customer = await loadCustomer();
            if (!account.firstName || !account.lastName) {
              // Primeiro envio: o nome do cadastro da BlindPay, guardado para
              // a pessoa conferir e corrigir se a Etherfuse recusar.
              account = await this.prisma.etherfuseAccount.update({
                where: { id: account.id },
                data: splitName(
                  customer.first_name,
                  customer.last_name,
                  customer.legal_name ?? base.name,
                ),
              });
            }
            await this.etherfuse.submitVerification(
              account.organizationId,
              personalData(account, customer),
            );
            break;
          }
          case 'identityDocument': {
            const withProof =
              !!account.addressProofUrl &&
              sendAddressProofWithDocument(kyc.requirements ?? [], sent);
            await this.etherfuse.uploadDocuments(account.organizationId, {
              ...(await this.identityFiles(account, await loadCustomer())),
              ...(withProof ? await this.addressProofFiles(account) : {}),
            });
            if (withProof) sent.proofOfAddress = new Date().toISOString();
            break;
          }
          case 'proofOfAddress':
            if (!account.addressProofUrl) continue;
            await this.etherfuse.uploadDocuments(
              account.organizationId,
              await this.addressProofFiles(account),
            );
            break;
          case 'occupation':
            if (!account.occupationCode) continue;
            await this.etherfuse.submitOccupation(account.organizationId, {
              code: account.occupationCode,
              jobTitle: account.occupationLabel ?? account.occupationCode,
            });
            break;
        }
        sent[item] = new Date().toISOString();
        account = await this.saveSent(account, sent);
        progressed = true;
        this.logger.log(`Cadastro Etherfuse ${account.id}: ${item} enviado`);
      }
      if (!progressed) break;
      // O que a Etherfuse pede depois dos envios.
      kyc = await this.etherfuse.getKyc(account.organizationId);
    }

    account = await this.saveKyc(account, kyc);
    return this.registerAccounts(account, base);
  }

  private async createOrganization(
    account: EtherfuseAccount,
    base: BaseReceiver,
  ): Promise<void> {
    const email = await this.emailFor(account.userId, base);
    try {
      await this.etherfuse.createOrganization({
        id: account.organizationId,
        accountType: 'personal',
        displayName: base.name,
        userInfo: { displayName: base.name, email },
      });
    } catch (err) {
      // Já criado (a resposta da primeira tentativa se perdeu).
      if (err instanceof EtherfuseApiError && err.status === 409) return;
      throw err;
    }
  }

  private saveSent(
    account: EtherfuseAccount,
    sent: SentMarks,
  ): Promise<EtherfuseAccount> {
    return this.prisma.etherfuseAccount.update({
      where: { id: account.id },
      data: { sent },
    });
  }

  private saveKyc(
    account: EtherfuseAccount,
    kyc: EtherfuseKyc,
  ): Promise<EtherfuseAccount> {
    const approved = kyc.status === 'approved';
    return this.prisma.etherfuseAccount.update({
      where: { id: account.id },
      data: {
        status: kyc.status,
        needsWork: !!kyc.needsWork,
        requirements: (kyc.requirements ??
          []) as unknown as Prisma.InputJsonValue,
        rejectionReason: kyc.currentRejectionReason ?? kyc.userMessage ?? null,
        ...(approved && !account.approvedAt
          ? {
              approvedAt: kyc.approvedAt
                ? new Date(kyc.approvedAt)
                : new Date(),
            }
          : {}),
      },
    });
  }

  /** Aviso de cadastro: o próximo passo vai sem esperar a pessoa voltar. */
  async onKycUpdated(organizationId: string): Promise<void> {
    const account = await this.prisma.etherfuseAccount.findUnique({
      where: { organizationId },
    });
    if (!account) {
      this.logger.warn(`Aviso de cadastro de cliente desconhecido`);
      return;
    }
    await this.advance(account);
  }

  // ─── Contas na Etherfuse ────────────────────────────────────────────────────

  /**
   * A carteira vai logo; a CLABE, depois da aprovação (a Etherfuse preenche o
   * titular pelo cadastro aprovado). Registrar de novo devolve a mesma conta.
   * Conta registrada que ainda não ficou pronta é relida, sem depender do aviso.
   */
  private async registerAccounts(
    start: EtherfuseAccount,
    base: BaseReceiver,
  ): Promise<EtherfuseAccount> {
    let account = start;
    const wallet = base.blockchainWallets[0];
    if (
      wallet &&
      (!account.walletAccountId || account.walletAddress !== wallet.address)
    ) {
      const registered = await this.etherfuse.registerPaymentAccount(
        account.organizationId,
        {
          kind: 'wallet',
          label: 'PigFi',
          accountDetails: {
            kind: 'address',
            address: wallet.address,
            chain: 'stellar',
          },
        },
      );
      account = await this.prisma.etherfuseAccount.update({
        where: { id: account.id },
        data: {
          walletAccountId: registered.id,
          walletAddress: wallet.address,
          walletAccountReady: isReady(registered, 'stellar'),
        },
      });
    } else if (account.walletAccountId && !account.walletAccountReady) {
      // O aviso de conta pode não ter chegado: relê, como a CLABE.
      const current = await this.etherfuse.getPaymentAccount(
        account.organizationId,
        account.walletAccountId,
      );
      account = await this.prisma.etherfuseAccount.update({
        where: { id: account.id },
        data: { walletAccountReady: isReady(current, 'stellar') },
      });
    }

    if (account.status !== 'approved') return account;
    const clabe = clabeOf(base);
    if (!clabe) {
      this.logger.warn(`Cadastro Etherfuse ${account.id}: sem CLABE no México`);
      return account;
    }
    if (account.bankAccountId && account.bankClabe === clabe) {
      if (account.bankAccountReady) return account;
      const current = await this.etherfuse.getPaymentAccount(
        account.organizationId,
        account.bankAccountId,
      );
      return this.prisma.etherfuseAccount.update({
        where: { id: account.id },
        data: { bankAccountReady: isReady(current, 'spei') },
      });
    }
    const registered = await this.registerClabe(account, clabe, base);
    return this.prisma.etherfuseAccount.update({
      where: { id: account.id },
      data: {
        bankAccountId: registered.id,
        bankClabe: clabe,
        bankAccountReady: isReady(registered, 'spei'),
      },
    });
  }

  private async registerClabe(
    account: EtherfuseAccount,
    clabe: string,
    base: BaseReceiver,
  ): Promise<EtherfusePaymentAccount> {
    const body = {
      kind: 'bank' as const,
      label: 'CLABE',
      accountDetails: { kind: 'clabe' as const, clabe },
      country: 'MX' as const,
      currency: 'MXN' as const,
    };
    try {
      return await this.etherfuse.registerPaymentAccount(
        account.organizationId,
        body,
      );
    } catch (err) {
      // Titular que a Etherfuse não preencheu: vai o que o cadastro tem.
      if (
        err instanceof EtherfuseApiError &&
        err.slug === 'registration-info-required' &&
        account.taxId
      ) {
        return this.etherfuse.registerPaymentAccount(account.organizationId, {
          ...body,
          registrationInfo: {
            accountHolderName: satName(
              account.firstName && account.lastName
                ? `${account.firstName} ${account.lastName}`
                : base.name,
            ),
            taxId: account.taxId,
          },
        });
      }
      throw err;
    }
  }

  /** Aviso de conta: marca a CLABE e a carteira como prontas. */
  async onPaymentAccountUpdated(
    organizationId: string,
    paymentAccount: EtherfusePaymentAccount,
  ): Promise<void> {
    const account = await this.prisma.etherfuseAccount.findUnique({
      where: { organizationId },
    });
    if (!account) return;
    if (paymentAccount.id === account.bankAccountId) {
      await this.prisma.etherfuseAccount.update({
        where: { id: account.id },
        data: { bankAccountReady: isReady(paymentAccount, 'spei') },
      });
    } else if (paymentAccount.id === account.walletAccountId) {
      await this.prisma.etherfuseAccount.update({
        where: { id: account.id },
        data: { walletAccountReady: isReady(paymentAccount, 'stellar') },
      });
    }
  }

  // ─── Selfie ─────────────────────────────────────────────────────────────────

  /**
   * Endereço de uso único, válido por 2 minutos, que o app abre na janela
   * interna. A página assina o token na hora e abre a tela da Etherfuse.
   */
  async verificationLink(
    userId: string,
  ): Promise<{ url: string; expiresAt: string }> {
    const account = await this.findAccount(userId);
    if (!account || !sentMarks(account).organization) {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_KYC_NOT_SUBMITTED',
        message: 'Envie os dados do cadastro antes da selfie.',
      });
    }
    if (account.status === 'approved') {
      throw new ConflictException({
        statusCode: 409,
        code: 'RAMP_KYC_ALREADY_APPROVED',
        message: 'O cadastro já está aprovado.',
      });
    }
    this.launchKey();
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + LAUNCH_TICKET_TTL_MS);
    await this.prisma.etherfuseAccount.update({
      where: { id: account.id },
      data: {
        launchTicketHash: hashTicket(ticket),
        launchTicketExpiresAt: expiresAt,
      },
    });
    return {
      url: `${this.publicApiUrl()}/ramp/etherfuse/launch/${ticket}`,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * A página que abre a tela da Etherfuse, uma vez só. Devolve `null` com o
   * endereço vencido ou já usado.
   */
  async launchPage(ticket: string): Promise<string | null> {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(ticket)) return null;
    const hash = hashTicket(ticket);
    const account = await this.prisma.etherfuseAccount.findUnique({
      where: { launchTicketHash: hash },
    });
    if (
      !account?.launchTicketExpiresAt ||
      account.launchTicketExpiresAt.getTime() <= Date.now()
    ) {
      return null;
    }
    // Uso único: só uma abertura apaga o código.
    const { count } = await this.prisma.etherfuseAccount.updateMany({
      where: { id: account.id, launchTicketHash: hash },
      data: { launchTicketHash: null, launchTicketExpiresAt: null },
    });
    if (count === 0) return null;
    return this.renderLaunch(account);
  }

  /** A chave pública do PigFi, no formato que a Etherfuse lê. */
  jwks() {
    const key = this.launchKey();
    return launchJwks(key.privateKey, key.keyId);
  }

  private async renderLaunch(account: EtherfuseAccount): Promise<string> {
    const base = await this.approvedBase(account.userId);
    const key = this.launchKey();
    const token = signLaunchToken(
      {
        issuer: key.issuer,
        audience: `${this.etherfuse.baseUrl}/auth/token`,
        organizationId: account.organizationId,
        email: await this.emailFor(account.userId, base),
        name: base.name,
      },
      key.privateKey,
      key.keyId,
    );
    return launchHtml(`${this.appUrl()}/auth/launch`, token);
  }

  private launchKey() {
    const privateKey = this.config.get<string>('ETHERFUSE_LAUNCH_PRIVATE_KEY');
    const keyId = this.config.get<string>('ETHERFUSE_LAUNCH_KEY_ID');
    const issuer = this.config.get<string>('ETHERFUSE_LAUNCH_ISSUER');
    if (!privateKey || !keyId || !issuer) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'RAMP_KYC_SCREEN_UNAVAILABLE',
        message: 'A verificação não está disponível.',
      });
    }
    return { privateKey, keyId, issuer };
  }

  private appUrl(): string {
    return (
      this.config.get<string>('ETHERFUSE_APP_URL') ||
      (this.etherfuse.isSandbox
        ? 'https://sandbox.etherfuse.com'
        : 'https://app.etherfuse.com')
    ).replace(/\/+$/, '');
  }

  private publicApiUrl(): string {
    const url = this.config.get<string>('PUBLIC_API_URL');
    if (!url) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'RAMP_KYC_SCREEN_UNAVAILABLE',
        message: 'A verificação não está disponível.',
      });
    }
    return url.replace(/\/+$/, '');
  }

  // ─── Dados do cadastro do México ────────────────────────────────────────────

  /** O cadastro do México aprovado na BlindPay, base da Etherfuse. */
  /**
   * Cadastro novo só com depósito ou saque do México pela Etherfuse liberado
   * para a conta (ligado, ou restrito com ela na lista): a mesma liberação das
   * rotas, mudada sem deploy. Quem já começou segue até o fim.
   */
  private async assertOnboardingOpen(userId: string): Promise<void> {
    const configs = await this.prisma.rampRouteConfig.findMany({
      where: { country: 'MX', provider: 'etherfuse' },
    });
    if (configs.some((config) => isRouteAvailable(config, userId))) return;
    throw new ForbiddenException({
      statusCode: 403,
      code: 'RAMP_ROUTE_UNAVAILABLE',
      message: 'Cadastro indisponível para esta conta neste país.',
    });
  }

  async approvedBase(userId: string): Promise<BaseReceiver> {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { userId_country: { userId, country: 'MX' } },
      include: BASE_INCLUDE,
    });
    if (!receiver || !APPROVED_KYC.has(receiver.kycStatus)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'RAMP_KYC_REQUIRED',
        message: 'O cadastro do México precisa estar aprovado.',
      });
    }
    return receiver;
  }

  private async emailFor(userId: string, base: BaseReceiver): Promise<string> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    if (user?.email?.trim()) return user.email.trim();
    const customer = await this.blindpay.getReceiver(base.blindpayReceiverId);
    return customer.email ?? '';
  }

  /** O documento novo do reenvio ou, sem ele, o do cadastro da BlindPay. */
  private async identityFiles(
    account: EtherfuseAccount,
    customer: BlindPayCustomer,
  ): Promise<{
    idType: EtherfuseIdType;
    idFront: EtherfuseUploadFile;
    idBack?: EtherfuseUploadFile;
  }> {
    const own = !!account.documentFrontUrl;
    const type = toIdType(own ? account.documentType : customer.id_doc_type);
    const front = own ? account.documentFrontUrl : customer.id_doc_front_file;
    const back = own ? account.documentBackUrl : customer.id_doc_back_file;
    if (!front) throw new Error('Documento sem a frente');
    return {
      idType: type,
      idFront: await this.download(front, 'id-front'),
      ...(type !== 'PASSPORT' && back
        ? { idBack: await this.download(back, 'id-back') }
        : {}),
    };
  }

  private async addressProofFiles(account: EtherfuseAccount) {
    return {
      proofOfAddress: await this.download(
        account.addressProofUrl as string,
        'proof-of-address',
      ),
      proofOfAddressType: (account.addressProofType ??
        'UTILITY_BILL') as EtherfuseAddressProofType,
    };
  }

  /** Arquivo do depósito privado de cadastros, pelo link temporário. */
  private async download(
    fileUrl: string,
    name: string,
  ): Promise<EtherfuseUploadFile> {
    const { file_url } = await this.blindpay.presignFile(fileUrl);
    const response = await axios.get<ArrayBuffer>(file_url, {
      responseType: 'arraybuffer',
      timeout: 30_000,
      maxContentLength: 10 * 1024 * 1024,
    });
    const contentType = String(
      response.headers['content-type'] ?? 'application/octet-stream',
    ).split(';')[0];
    const extension =
      contentType === 'application/pdf'
        ? 'pdf'
        : contentType === 'image/png'
          ? 'png'
          : 'jpg';
    return {
      buffer: Buffer.from(response.data),
      filename: `${name}.${extension}`,
      contentType,
    };
  }
}

function personalData(account: EtherfuseAccount, customer: BlindPayCustomer) {
  // O nome guardado (o da BlindPay ou o corrigido), no formato do SAT.
  return {
    firstName: satName(account.firstName),
    lastName: satName(account.lastName),
    dateOfBirth: (customer.date_of_birth ?? '').slice(0, 10),
    taxId: account.taxId as string,
    country: 'MEX',
    address: {
      street: [customer.address_line_1, customer.address_line_2]
        .filter((s) => s?.trim())
        .join(', '),
      city: customer.city ?? '',
      country: alpha3(customer.country),
      ...(customer.state_province_region
        ? { region: customer.state_province_region }
        : {}),
      ...(customer.postal_code ? { postalCode: customer.postal_code } : {}),
    },
    // No México, o número fiscal da BlindPay é o CURP.
    ...(customer.tax_id ? { additionalInfo: { curp: customer.tax_id } } : {}),
  };
}

function toIdType(value: string | null | undefined): EtherfuseIdType {
  switch ((value ?? '').toUpperCase()) {
    case 'PASSPORT':
      return 'PASSPORT';
    case 'DRIVERS':
    case 'DRIVERS_LICENSE':
      return 'DRIVERS';
    default:
      return 'ID_CARD';
  }
}

/** A CLABE da conta de saque do México (18 dígitos). */
function clabeOf(base: BaseReceiver): string | null {
  for (const account of base.bankAccounts) {
    const details = (account.details ?? {}) as Record<string, unknown>;
    const clabe = details.spei_clabe;
    if (typeof clabe === 'string' && /^\d{18}$/.test(clabe)) return clabe;
  }
  return null;
}

/** Cadastro da Etherfuse com o que o depósito e o saque usam. */
export type ReadyEtherfuseAccount = EtherfuseAccount & {
  walletAccountId: string;
  bankAccountId: string;
  bankClabe: string;
};

function isOrderReady(
  account: EtherfuseAccount,
): account is ReadyEtherfuseAccount {
  return (
    account.status === 'approved' &&
    Boolean(account.walletAccountId) &&
    account.walletAccountReady &&
    Boolean(account.bankAccountId) &&
    Boolean(account.bankClabe) &&
    account.bankAccountReady
  );
}

/** Pronta para o que o PigFi faz com ela: depósito e saque. */
function isReady(account: EtherfusePaymentAccount, rail: string): boolean {
  const r = account.rails?.[rail];
  if (!r) return account.status === 'ready';
  return r.source?.status === 'ready' || r.destination?.status === 'ready';
}

function hashTicket(ticket: string): string {
  return createHash('sha256').update(ticket).digest('hex');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** O formulário vai sozinho para a Etherfuse, com a tela em espanhol. */
function launchHtml(action: string, token: string): string {
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>PigFi</title></head>
<body>
<form id="launch" method="POST" action="${escapeHtml(action)}">
<input type="hidden" name="grant_type" value="urn:ietf:params:oauth:grant-type:jwt-bearer">
<input type="hidden" name="assertion" value="${escapeHtml(token)}">
<input type="hidden" name="target" value="/idv?lang=es">
</form>
<script>document.getElementById('launch').submit();</script>
</body></html>`;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
