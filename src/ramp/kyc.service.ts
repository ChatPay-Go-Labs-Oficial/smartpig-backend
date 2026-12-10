import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BlindPayKycStatus,
  Prisma,
  type BlindPayReceiver as BlindPayReceiverRow,
} from '@prisma/client';
import { PrismaService } from '../infra/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BlindPayService } from '../blindpay/blindpay.service';
import type {
  BlindPayAnalyzeType,
  BlindPayRfi,
  BlindPayKycStatusValue,
  BlindPayReceiver,
} from '../blindpay/dto/blindpay.dto';
import { CreateReceiverDto } from './dto/ramp.dto';
import { kycRejectionOf } from './kyc-rejection';
import { receiverWhere } from './kyc-receiver';
import type { KycAnalyzeKind, KycFileItem } from './kyc-files';
import {
  kycNotificationCopy,
  type KycCopyInput,
  type KycNotificationType,
} from './kyc-notification-copy';
import { DEFAULT_RAMP_COUNTRY, findRampRail, RAMP_RAILS } from './ramp-rails';
import { validateRfiResponse } from './rfi-validation';
import { stellarNetwork } from './ramp-network';
import {
  assertEnhancedFields,
  assertIdDocAllowed,
  bankAccountParamsFromStored,
  buildReceiverParams,
  detailsWithBeneficiary,
  getRampRail,
  railError,
  resolveKycType,
} from './ramp-rail-validation';

/** Statuses em que existe um RFI aberto para o customer. */
const RFI_STATUSES: BlindPayKycStatus[] = [
  BlindPayKycStatus.COMPLIANCE_REQUEST,
  BlindPayKycStatus.APPROVED_RFI,
];

const STATUS_MAP: Record<BlindPayKycStatusValue, BlindPayKycStatus> = {
  verifying: BlindPayKycStatus.VERIFYING,
  // Em análise por uma pessoa da BlindPay: para o app, "em análise".
  pending_review: BlindPayKycStatus.VERIFYING,
  approved: BlindPayKycStatus.APPROVED,
  rejected: BlindPayKycStatus.REJECTED,
  compliance_request: BlindPayKycStatus.COMPLIANCE_REQUEST,
  approved_rfi: BlindPayKycStatus.APPROVED_RFI,
};

/** Lembrete do pedido de informação: 3 dias antes do prazo, a partir das 9h no fuso do país. */
const REMINDER_DAYS_BEFORE = 3;
const REMINDER_HOUR = 9;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Pedidos sem prazo lidos de novo por rodada da rotina dos lembretes. */
const MISSING_DEADLINE_BATCH = 50;

/** O que o app manda para a pré-análise → o tipo da BlindPay. */
const ANALYZE_TYPE: Record<KycAnalyzeKind, BlindPayAnalyzeType> = {
  document: 'identity_document',
  passport: 'passport',
  selfie: 'selfie',
  address_proof: 'proof_of_address',
};

/** Resultado da pré-análise no formato neutro (Figma 41h, 41i e 43v). */
export type KycPhotoQuality = 'good' | 'attention' | 'risk' | 'unknown';
const QUALITY: Record<string, KycPhotoQuality> = {
  high: 'good',
  medium: 'attention',
  low: 'risk',
};

/** Arquivos do cadastro que o app pode abrir → campo no cadastro da BlindPay. */
const FILE_FIELD: Record<KycFileItem, keyof BlindPayReceiver> = {
  document_front: 'id_doc_front_file',
  document_back: 'id_doc_back_file',
  selfie: 'selfie_file',
  address_proof: 'proof_of_address_doc_file',
  source_of_funds: 'source_of_funds_doc_file',
};

/** O que o aviso de mudança de situação já tem em mãos, para não buscar de novo. */
interface TransitionContext {
  warnings: unknown;
  remote?: BlindPayReceiver | null;
  /** `undefined`: não buscado ainda. */
  rfi?: BlindPayRfi | null;
}

interface ReceiverRef {
  id: string;
  userId: string;
  blindpayReceiverId: string;
  country: string;
}

export interface KycStatusResult {
  kycStatus: BlindPayKycStatus;
  rejectionReason: string | null;
  warnings: unknown;
  rfi: BlindPayRfi | null;
  /** `true` só quando a rejeição admite uma nova tentativa do usuário. */
  canResubmit: boolean;
  updatedAt: Date;
}

/**
 * Tudo que envolve o ciclo de vida do KYC BlindPay: consultar o status real,
 * responder RFI e refazer o KYC depois de uma rejeição.
 *
 * Vive separado do `RampService` porque a BlindPay trata rejeição e RFI como
 * caminhos distintos — RFI se resolve no customer existente, rejeição exige um
 * customer novo — e essa assimetria já é lógica suficiente para um serviço.
 */
@Injectable()
export class RampKycService {
  private readonly logger = new Logger(RampKycService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly blindpay: BlindPayService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
  ) {}

  // ─── Status ────────────────────────────────────────────────────────────────

  /**
   * Busca o status na BlindPay, persiste e devolve — junto do RFI aberto,
   * quando houver. É o endpoint que o app faz poll enquanto o KYC não fecha.
   */
  async getKycStatus(
    userId: string,
    country?: string,
  ): Promise<KycStatusResult> {
    return this.refreshStatus(await this.requireReceiver(userId, country));
  }

  /**
   * O mesmo, para um cadastro já achado: a situação neutra também
   * passa por aqui, e a mudança é gravada e avisada do mesmo jeito.
   */
  async refreshStatus(receiver: BlindPayReceiverRow): Promise<KycStatusResult> {
    const userId = receiver.userId;
    const remote = await this.blindpay.getReceiver(receiver.blindpayReceiverId);
    const kycStatus = this.mapStatus(remote.kyc_status);
    const warnings = remote.kyc_warnings ?? remote.fraud_warnings ?? null;
    const rejectionReason =
      kycStatus === BlindPayKycStatus.REJECTED
        ? this.extractReason(remote.kyc_warnings ?? remote.fraud_warnings)
        : null;

    const updated = await this.persistStatus(receiver.id, userId, {
      kycStatus,
      warnings,
      rejectionReason,
    });

    // Só vale gastar a chamada extra quando o status indica RFI aberto. O erro
    // dela só sobe depois do aviso, para a mudança não ficar sem push.
    let rfi: BlindPayRfi | null = null;
    let rfiError: Error | null = null;
    if (RFI_STATUSES.includes(kycStatus)) {
      try {
        rfi = await this.blindpay.getRfi(receiver.blindpayReceiverId);
        await this.saveRfiDeadline(receiver.id, rfi);
      } catch (err) {
        rfiError = err instanceof Error ? err : new Error(String(err));
      }
    }
    await this.notifyKycTransition(
      { ...receiver, userId },
      receiver.kycStatus,
      kycStatus,
      {
        warnings,
        remote,
        // Pedido não lido: avisa sem o prazo, sem tentar de novo.
        rfi: rfiError ? null : rfi,
      },
    );
    if (rfiError) throw rfiError;

    return {
      kycStatus,
      rejectionReason,
      warnings,
      rfi,
      canResubmit: kycStatus === BlindPayKycStatus.REJECTED,
      updatedAt: updated.kycUpdatedAt ?? updated.updatedAt,
    };
  }

  /**
   * Grava o status e, quando aprovado, marca o usuário como onboarded.
   *
   * `isOnboarded` só é ligado aqui — nunca desligado. Rebaixar a flag quebraria
   * usuários que chegaram ao app por outro caminho de onboarding; o gate de
   * ramp usa `kycStatus`, que é a fonte de verdade para a BlindPay.
   */
  private async persistStatus(
    receiverId: string,
    userId: string,
    data: {
      kycStatus: BlindPayKycStatus;
      warnings: unknown;
      rejectionReason: string | null;
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const receiver = await tx.blindPayReceiver.update({
        where: { id: receiverId },
        data: {
          kycStatus: data.kycStatus,
          kycWarnings: data.warnings ?? Prisma.DbNull,
          rejectionReason: data.rejectionReason,
          kycUpdatedAt: new Date(),
          // O prazo só vale com o pedido de informação aberto.
          ...(RFI_STATUSES.includes(data.kycStatus)
            ? {}
            : { rfiExpiresAt: null }),
        },
      });

      if (data.kycStatus === BlindPayKycStatus.APPROVED) {
        await tx.user.update({
          where: { id: userId },
          data: { isOnboarded: true },
        });
      }

      return receiver;
    });
  }

  /** Aplica ao banco um `kyc_status` vindo do webhook, achando o receiver pelo id da BlindPay. */
  async applyWebhookStatus(
    blindpayReceiverId: string,
    rawStatus: string | undefined,
    warnings: unknown,
  ): Promise<void> {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: { blindpayReceiverId },
      select: {
        id: true,
        userId: true,
        blindpayReceiverId: true,
        country: true,
        kycStatus: true,
      },
    });
    if (!receiver) {
      // Customer criado fora do app, ou já arquivado por um reenvio. Nada a fazer.
      this.logger.warn(
        `Webhook customer.* para receiver desconhecido: ${blindpayReceiverId}`,
      );
      return;
    }

    const kycStatus = this.mapStatus(rawStatus);
    await this.persistStatus(receiver.id, receiver.userId, {
      kycStatus,
      warnings,
      rejectionReason:
        kycStatus === BlindPayKycStatus.REJECTED
          ? this.extractReason(warnings)
          : null,
    });
    await this.notifyKycTransition(receiver, receiver.kycStatus, kycStatus, {
      warnings,
    });
  }

  /**
   * Avisos do cadastro no celular (Figma 43x e 43y), só na transição e depois
   * de gravar. O webhook e o poll do app podem ver a mesma mudança; o
   * dedupeKey leva o id do customer na BlindPay, então um reenvio (customer
   * novo) recusado de novo também avisa.
   *
   * - Aprovado.
   * - Recusado: "ação necessária" quando só alguns itens voltam (diz qual,
   *   se for um só); "não aprovado" sem reenvio ou com motivo desconhecido.
   *   Os dois dividem a chave: uma recusa, um aviso.
   * - Pedido de informação aberto: com o prazo; a chave leva o id do pedido.
   */
  private async notifyKycTransition(
    receiver: ReceiverRef,
    previous: BlindPayKycStatus | undefined,
    next: BlindPayKycStatus,
    ctx: TransitionContext,
  ): Promise<void> {
    if (previous === next) return;
    const bpId = receiver.blindpayReceiverId;

    if (next === BlindPayKycStatus.APPROVED) {
      await this.notifyKyc(receiver, 'KYC_APPROVED', `kyc:${bpId}:${next}`, {});
      return;
    }

    if (next === BlindPayKycStatus.REJECTED) {
      const rejection = kycRejectionOf(ctx.warnings, receiver.country);
      if (rejection.type !== 'fix') {
        await this.notifyKyc(
          receiver,
          'KYC_REJECTED',
          `kyc:${bpId}:${next}`,
          {},
        );
        return;
      }
      const needsDocName =
        rejection.fixes.length === 1 && rejection.fixes[0].item === 'document';
      const remote =
        ctx.remote ??
        (needsDocName ? await this.fetchReceiverQuietly(bpId) : null);
      await this.notifyKyc(
        receiver,
        'KYC_ACTION_REQUIRED',
        `kyc:${bpId}:${next}`,
        { fixes: rejection.fixes, docType: remote?.id_doc_type ?? null },
      );
      return;
    }

    if (
      RFI_STATUSES.includes(next) &&
      !(previous && RFI_STATUSES.includes(previous))
    ) {
      let rfi = ctx.rfi;
      if (rfi === undefined) {
        try {
          rfi = await this.blindpay.getRfi(bpId);
          await this.saveRfiDeadline(receiver.id, rfi);
        } catch (err) {
          this.logger.warn(
            `Pedido de informação de ${bpId} não lido: ${errorMessage(err)}`,
          );
          rfi = null;
        }
      }
      await this.notifyKyc(
        receiver,
        'KYC_INFO_REQUESTED',
        `kyc:${bpId}:RFI:${rfi?.id ?? next}`,
        { deadline: parseDate(rfi?.expires_at) },
      );
    }
  }

  /** Um aviso do cadastro, com o texto no idioma do aparelho. */
  private async notifyKyc(
    receiver: ReceiverRef,
    type: KycNotificationType,
    dedupeKey: string,
    extra: Pick<KycCopyInput, 'fixes' | 'docType' | 'deadline'>,
  ): Promise<void> {
    const rail =
      findRampRail(receiver.country) ?? RAMP_RAILS[DEFAULT_RAMP_COUNTRY];
    const input: KycCopyInput = {
      country: rail.country,
      timeZone: rail.timeZone,
      ...extra,
    };
    await this.notifications.notify({
      userId: receiver.userId,
      type,
      dedupeKey,
      data: { blindpayReceiverId: receiver.blindpayReceiverId },
      localized: (language) => kycNotificationCopy(type, input, language),
    });
  }

  /** O nome do documento no aviso é um detalhe: sem ele, "do documento". */
  private async fetchReceiverQuietly(
    blindpayReceiverId: string,
  ): Promise<BlindPayReceiver | null> {
    try {
      return await this.blindpay.getReceiver(blindpayReceiverId);
    } catch (err) {
      this.logger.warn(
        `Cadastro ${blindpayReceiverId} não lido para o aviso: ${errorMessage(err)}`,
      );
      return null;
    }
  }

  private async saveRfiDeadline(
    receiverId: string,
    rfi: BlindPayRfi | null,
  ): Promise<void> {
    const deadline = parseDate(rfi?.expires_at);
    if (!deadline) return;
    await this.prisma.blindPayReceiver.update({
      where: { id: receiverId },
      data: { rfiExpiresAt: deadline },
    });
  }

  // ─── Lembrete do pedido de informação ──────────────────────────────────────

  /**
   * Pedido aberto sem prazo guardado: a leitura do pedido falhou no aviso, e o
   * mesmo status não volta a lê-lo. A rotina dos lembretes tenta de novo antes
   * de cada rodada, para o lembrete não depender de a pessoa abrir o app.
   * Devolve quantos prazos foram gravados.
   */
  async fillMissingRfiDeadlines(): Promise<number> {
    const missing = await this.prisma.blindPayReceiver.findMany({
      where: { kycStatus: { in: RFI_STATUSES }, rfiExpiresAt: null },
      select: { id: true, blindpayReceiverId: true },
      orderBy: { updatedAt: 'asc' },
      take: MISSING_DEADLINE_BATCH,
    });
    let filled = 0;
    for (const receiver of missing) {
      try {
        const rfi = await this.blindpay.getRfi(receiver.blindpayReceiverId);
        if (!parseDate(rfi?.expires_at)) continue;
        await this.saveRfiDeadline(receiver.id, rfi);
        filled++;
      } catch (err) {
        this.logger.warn(
          `Prazo do pedido de ${receiver.blindpayReceiverId} não lido: ${errorMessage(err)}`,
        );
      }
    }
    return filled;
  }

  /**
   * Lembrete 3 dias antes do prazo do pedido de informação, a partir das 9h no
   * fuso do país, se ainda não houver resposta. Roda de hora em hora; a chave
   * do aviso garante um lembrete por pedido. Devolve quantos foram avisados.
   */
  async sendRfiReminders(now = new Date()): Promise<number> {
    const due = await this.prisma.blindPayReceiver.findMany({
      where: {
        kycStatus: { in: RFI_STATUSES },
        rfiExpiresAt: {
          gt: now,
          lte: new Date(now.getTime() + (REMINDER_DAYS_BEFORE + 1) * DAY_MS),
        },
      },
      select: {
        id: true,
        userId: true,
        blindpayReceiverId: true,
        country: true,
        rfiExpiresAt: true,
      },
    });

    let sent = 0;
    for (const receiver of due) {
      const rail =
        findRampRail(receiver.country) ?? RAMP_RAILS[DEFAULT_RAMP_COUNTRY];
      if (!isReminderTime(now, receiver.rfiExpiresAt!, rail.timeZone)) continue;

      let rfi: BlindPayRfi | null;
      try {
        rfi = await this.blindpay.getRfi(receiver.blindpayReceiverId);
      } catch (err) {
        this.logger.warn(
          `Lembrete de ${receiver.blindpayReceiverId}: pedido não lido: ${errorMessage(err)}`,
        );
        continue;
      }
      // Já respondido (pelo app ou pelo painel) ou encerrado: sem lembrete.
      if (!rfi || rfi.status !== 'pending') continue;
      const deadline = parseDate(rfi.expires_at);
      if (!deadline) continue;
      if (deadline.getTime() !== receiver.rfiExpiresAt!.getTime()) {
        await this.saveRfiDeadline(receiver.id, rfi);
        if (!isReminderTime(now, deadline, rail.timeZone)) continue;
      }

      await this.notifyKyc(
        receiver,
        'KYC_INFO_REMINDER',
        `kyc:${receiver.blindpayReceiverId}:RFI_REMINDER:${rfi.id}`,
        { deadline },
      );
      sent++;
    }
    return sent;
  }

  // ─── Pré-análise e arquivos enviados ───────────────────────────────────────

  /**
   * Pré-análise de uma foto (ou PDF) antes do envio (Figma 41g a 41i, 43v). A
   * BlindPay devolve só um nível; a frase em inglês não sai daqui. A foto não
   * é guardada. Qualquer falha vira `unknown` e o app segue sem bloquear.
   */
  async analyzeFile(
    file: { buffer: Buffer; originalname: string; mimetype: string },
    kind: KycAnalyzeKind,
  ): Promise<{ quality: KycPhotoQuality }> {
    try {
      const result = await this.blindpay.analyzeFile(
        file.buffer,
        file.originalname,
        file.mimetype,
        ANALYZE_TYPE[kind],
      );
      return { quality: QUALITY[result?.approval_rate] ?? 'unknown' };
    } catch (err) {
      this.logger.warn(`Pré-análise (${kind}) falhou: ${errorMessage(err)}`);
      return { quality: 'unknown' };
    }
  }

  /**
   * Link temporário (1 hora) para abrir um arquivo do próprio cadastro (Figma
   * 43c, 43r, 42f e 42b). O endereço do arquivo vem do cadastro da pessoa na
   * BlindPay, nunca do app; nada é guardado aqui.
   */
  async fileLinkFor(
    receiver: Pick<BlindPayReceiverRow, 'blindpayReceiverId'>,
    item: KycFileItem,
  ): Promise<{ url: string; expiresAt: string }> {
    const remote = await this.blindpay.getReceiver(receiver.blindpayReceiverId);
    const fileUrl = remote[FILE_FIELD[item]];
    if (typeof fileUrl !== 'string' || !fileUrl) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'KYC_FILE_NOT_FOUND',
        message: 'Este arquivo não faz parte do cadastro.',
      });
    }
    const signed = await this.blindpay.presignFile(fileUrl);
    return { url: signed.file_url, expiresAt: signed.expires_at };
  }

  // ─── Reenvio após rejeição ─────────────────────────────────────────────────

  /**
   * Refaz o KYC criando um customer BlindPay novo.
   *
   * A doc é explícita: não dá para corrigir o KYC de um customer existente. Por
   * isso as contas bancárias e a blockchain wallet também precisam ser
   * recriadas — elas ficam presas ao customer antigo. O usuário não redigita
   * nada: reaproveitamos os dados de conta (chave Pix ou `details`) e o
   * endereço Stellar já salvos.
   *
   * O país não muda no reenvio: contas e transações existentes pertencem ao
   * rail original.
   */
  async resubmitReceiver(dto: CreateReceiverDto) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, dto.userId, dto.country),
      include: { bankAccounts: true, blockchainWallets: true },
    });
    if (!receiver) {
      throw new NotFoundException('Receiver not found — create it first');
    }
    if (receiver.kycStatus !== BlindPayKycStatus.REJECTED) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'KYC_NOT_REJECTED',
        message:
          'O reenvio de KYC só é permitido depois de uma rejeição. Consulte o status atual.',
      });
    }

    // Um `tos_id` só pode ser vinculado a UM customer ("can only ever be linked
    // to one customer"), e o reenvio cria um customer novo — o do cadastro
    // anterior já está queimado. Sem aceitação nova não há o que enviar.
    if (!dto.tosId) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'TOS_REQUIRED',
        message:
          'É necessário aceitar os Termos de Uso novamente antes de reenviar o KYC.',
      });
    }

    const savedRail = getRampRail(receiver.country);
    const rail = getRampRail(dto.country ?? savedRail.country);
    if (rail !== savedRail) {
      throw railError(
        'RECEIVER_COUNTRY_MISMATCH',
        `O reenvio de KYC precisa manter o país do cadastro (${savedRail.country}).`,
        { country: `Use ${savedRail.country}.` },
      );
    }
    const kycType = resolveKycType(rail, dto);
    assertEnhancedFields(dto, kycType);
    assertIdDocAllowed(rail, dto);

    const name =
      [dto.firstName, dto.lastName].filter(Boolean).join(' ') || receiver.name;

    // Confere antes de criar o customer novo: um customer criado e abandonado
    // na BlindPay não tem volta, e o usuário ficaria sem a conta antiga.
    const nameParts = { firstName: dto.firstName, lastName: dto.lastName };
    const accountParams = receiver.bankAccounts.map((account) => ({
      localId: account.id,
      params: bankAccountParamsFromStored(account, name, nameParts),
      details: detailsWithBeneficiary(account.details, name, nameParts),
    }));
    if (accountParams.some((account) => account.params === null)) {
      throw railError(
        'BANK_ACCOUNT_NOT_REBUILDABLE',
        'Não foi possível recriar uma das contas bancárias cadastradas. Fale com o suporte para concluir o reenvio.',
      );
    }

    const created = await this.blindpay.createReceiver(
      buildReceiverParams(dto, rail, kycType),
    );

    // As chamadas de rede acontecem antes da transação: o Prisma não pode
    // segurar uma transação aberta esperando HTTP externo.
    const network = stellarNetwork(this.config);
    const rebuiltAccounts = await Promise.all(
      accountParams.map(async (account) => ({
        localId: account.localId,
        details: account.details,
        remoteId: (
          await this.blindpay.createBankAccount(created.id, account.params!)
        ).id,
      })),
    );
    const rebuiltWallets = await Promise.all(
      receiver.blockchainWallets.map(async (wallet) => ({
        localId: wallet.id,
        remoteId: (
          await this.blindpay.createBlockchainWallet(created.id, {
            name: `Stellar wallet for ${name}`,
            network,
            address: wallet.address,
          })
        ).id,
      })),
    );

    return this.prisma.$transaction(async (tx) => {
      await tx.blindPayKycAttempt.create({
        data: {
          receiverId: receiver.id,
          blindpayReceiverId: receiver.blindpayReceiverId,
          kycStatus: receiver.kycStatus,
          rejectionReason: receiver.rejectionReason,
          warnings: (receiver.kycWarnings ??
            Prisma.DbNull) as Prisma.InputJsonValue,
        },
      });

      const updated = await tx.blindPayReceiver.update({
        where: { id: receiver.id },
        data: {
          blindpayReceiverId: created.id,
          name,
          taxId: dto.taxId ?? receiver.taxId,
          tosId: dto.tosId,
          kycStatus: BlindPayKycStatus.VERIFYING,
          kycWarnings: Prisma.DbNull,
          rejectionReason: null,
          kycUpdatedAt: new Date(),
          rfiExpiresAt: null,
          rfiAnsweredAt: null,
        },
      });

      for (const account of rebuiltAccounts) {
        await tx.blindPayBankAccount.update({
          where: { id: account.localId },
          data: {
            blindpayBankAccountId: account.remoteId,
            // O titular novo também no banco local (contas não-Pix).
            ...(account.details != null && { details: account.details }),
          },
        });
      }
      for (const wallet of rebuiltWallets) {
        await tx.blindPayBlockchainWallet.update({
          where: { id: wallet.localId },
          data: { blindpayWalletId: wallet.remoteId },
        });
      }

      return updated;
    });
  }

  // ─── RFI ───────────────────────────────────────────────────────────────────

  /** O pedido de informação aberto do cadastro; `null` sem pedido. */
  async rfiFor(
    receiver: Pick<BlindPayReceiverRow, 'blindpayReceiverId'>,
  ): Promise<BlindPayRfi | null> {
    return this.blindpay.getRfi(receiver.blindpayReceiverId);
  }

  /**
   * Valida a resposta contra os campos pedidos e envia. Em sucesso a BlindPay
   * devolve o customer para `verifying`, então espelhamos isso localmente em vez
   * de esperar o próximo poll.
   */
  async submitRfi(
    userId: string,
    responses: Record<string, unknown>,
    country?: string,
  ) {
    const receiver = await this.requireReceiver(userId, country);

    const rfi = await this.blindpay.getRfi(receiver.blindpayReceiverId);
    if (!rfi) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'RFI_NOT_FOUND',
        message: 'Não há solicitação de informações pendente.',
      });
    }
    if (rfi.status !== 'pending') {
      throw new BadRequestException({
        statusCode: 400,
        code: 'RFI_NOT_PENDING',
        message: `Esta solicitação já está com status "${rfi.status}" e não aceita mais respostas.`,
      });
    }

    const { fields, body } = validateRfiResponse(rfi, responses);
    if (Object.keys(fields).length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'RFI_INVALID',
        message: 'Revise os campos destacados antes de enviar.',
        fields,
      });
    }

    const result = await this.blindpay.submitRfi(
      receiver.blindpayReceiverId,
      body,
    );

    await this.prisma.blindPayReceiver.update({
      where: { id: receiver.id },
      data: {
        kycStatus: BlindPayKycStatus.VERIFYING,
        rejectionReason: null,
        kycUpdatedAt: new Date(),
        rfiExpiresAt: null,
        // A situação neutra mostra "em análise de novo" desde já, mesmo que
        // a BlindPay ainda devolva o pedido aberto por um tempo.
        rfiAnsweredAt: new Date(),
      },
    });

    return result;
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private async requireReceiver(userId: string, country?: string) {
    const receiver = await this.prisma.blindPayReceiver.findUnique({
      where: await receiverWhere(this.prisma, userId, country),
    });
    if (!receiver) {
      throw new NotFoundException('Receiver not found for this user');
    }
    return receiver;
  }

  private mapStatus(raw: string | null | undefined): BlindPayKycStatus {
    const mapped = STATUS_MAP[raw as BlindPayKycStatusValue];
    if (mapped) return mapped;
    // Status novo ou ausente: tratar como "ainda em análise" é o único default
    // seguro — nunca aprova nem rejeita por engano.
    this.logger.warn(
      `kyc_status desconhecido da BlindPay: ${String(raw)} — assumindo VERIFYING`,
    );
    return BlindPayKycStatus.VERIFYING;
  }

  /**
   * Achata `kyc_warnings` numa frase exibível.
   *
   * O formato não é documentado — já vimos array de strings e array de objetos.
   * Cobrimos os dois e caímos para `null` no resto, deixando o app usar a copy
   * genérica em vez de imprimir `[object Object]`.
   */
  private extractReason(warnings: unknown): string | null {
    const pick = (entry: unknown): string | null => {
      if (typeof entry === 'string') return entry.trim() || null;
      if (!entry || typeof entry !== 'object') return null;
      const record = entry as Record<string, unknown>;
      for (const key of ['message', 'reason', 'description', 'detail']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
      return null;
    };

    const list = Array.isArray(warnings) ? warnings : [warnings];
    const messages = list
      .map(pick)
      .filter((message): message is string => message !== null);

    return messages.length > 0 ? messages.join(' ') : null;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "2026-12-23" no fuso dado. */
function localDate(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  }).format(date);
}

function localHour(date: Date, timeZone: string): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      hourCycle: 'h23',
      timeZone,
    }).format(date),
  );
}

/**
 * Dia do lembrete: 3 dias de calendário antes do dia do prazo, no fuso do
 * país, a partir das 9h. Prazo em 26/12 → lembrete em 23/12, às 9h.
 */
export function isReminderTime(
  now: Date,
  deadline: Date,
  timeZone: string,
): boolean {
  const [y, m, d] = localDate(deadline, timeZone).split('-').map(Number);
  const reminderDay = new Date(Date.UTC(y, m - 1, d - REMINDER_DAYS_BEFORE))
    .toISOString()
    .slice(0, 10);
  return (
    localDate(now, timeZone) === reminderDay &&
    localHour(now, timeZone) >= REMINDER_HOUR
  );
}
