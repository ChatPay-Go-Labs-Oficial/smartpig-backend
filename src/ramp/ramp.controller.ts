import {
  BadRequestException,
  Body,
  Controller,
  Get,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { Public } from '../auth/privy/public.decorator';
import { CurrentUser } from '../auth/privy/current-user.decorator';
import { AccountOwnerService } from '../auth/privy/account-owner.service';
import { PrivyAuthService } from '../auth/privy/privy-auth.service';
import { RampService } from './ramp.service';
import { RampKycService } from './kyc.service';
import { KycSituationService } from './kyc-situation.service';
import { KYC_FILE_ITEMS, type KycFileItem } from './kyc-files';
import { RampCapabilitiesService } from './ramp-capabilities.service';
import { RampWebhookEventsService } from './ramp-webhook-events.service';
import type { RampStatus } from '@prisma/client';
import { toLegacyRampStatus } from './ramp-status';
import {
  AnalyzeKycFileDto,
  CreateBankAccountDto,
  CreateBlockchainWalletDto,
  CreateOfframpDto,
  CreateOnrampDto,
  CreateReceiverDto,
  InitiateTosDto,
  OfframpQuoteDto,
  OnrampQuoteDto,
  ResubmitReceiverDto,
  SubmitOfframpDto,
  SubmitRfiDto,
} from './dto/ramp.dto';

/** Limites de upload da BlindPay, replicados para falhar antes do round-trip. */
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
const ALLOWED_UPLOAD_MIMES = ['image/jpeg', 'image/png', 'application/pdf'];

/** Um cadastro por país. */
const COUNTRY_QUERY = ApiQuery({
  name: 'country',
  required: false,
  description:
    'País do cadastro (BR, MX, AR ou CO). Sem ele: o do Brasil, se houver; senão, o único.',
});

/**
 * A conta vem do token, nunca da requisicao.
 *
 * Vale para todo handler, inclusive os que registram destino de pagamento: uma
 * chave PIX ou wallet so pode ser anexada ao receiver do dono resolvido.
 *
 * O `userId` segue aceito nos DTOs porque o api client do app injeta o campo em
 * toda chamada e o ValidationPipe roda com `forbidNonWhitelisted`. Ele e
 * comparado com o dono resolvido e descartado, nunca usado como resposta.
 */
@ApiTags('Ramp')
@Controller()
export class RampController {
  private readonly logger = new Logger(RampController.name);

  constructor(
    private readonly rampService: RampService,
    private readonly kycService: RampKycService,
    private readonly kycSituations: KycSituationService,
    private readonly capabilities: RampCapabilitiesService,
    private readonly config: ConfigService,
    private readonly accountOwner: AccountOwnerService,
    private readonly privyAuthService: PrivyAuthService,
    private readonly webhookEvents: RampWebhookEventsService,
  ) {}

  // ─── Terms of Service ───────────────────────────────────────────────────────

  /**
   * Initiate BlindPay Terms of Service session.
   * Returns { tosUrl } — open this URL in a WebView/browser.
   * After acceptance, BlindPay redirects to redirectUrl?tos_id=to_XXXXXXXXXXXX.
   * Pass that tos_id in POST /ramp/receiver.
   */
  @Post('ramp/tos')
  @ApiOperation({
    summary: 'Initiate BlindPay ToS',
    description:
      'Starts a Terms of Service session. Returns a URL that must be opened in a browser/WebView.',
  })
  async initiateTos(
    @Body() dto: InitiateTosDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.rampService.initiateTos({ ...dto, userId });
  }

  // ─── KYC File Upload ────────────────────────────────────────────────────────

  /**
   * Upload a KYC document (selfie, ID front/back) to BlindPay.
   * Returns the hosted URL to be used in POST /ramp/receiver.
   *
   * multipart/form-data field name: "file"
   */
  @Post('ramp/upload')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Upload KYC document',
    description:
      'Uploads a file for KYC purposes. Returns the hosted URL for the document.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
        },
      },
    },
  })
  uploadKycFile(@UploadedFile() file: Express.Multer.File) {
    assertKycFile(file);
    return this.rampService
      .uploadKycFile(file.buffer, file.originalname, file.mimetype)
      .then((url) => ({ url }));
  }

  /**
   * Pré-análise de uma foto do cadastro antes do envio. Devolve só o nível
   * (`good`, `attention`, `risk` ou `unknown`); a foto não é guardada.
   */
  @Post('ramp/upload/analyze')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Pre-check a KYC photo',
    description:
      'Asks BlindPay how likely the photo is to be accepted. Returns quality good, attention or risk; unknown when the check fails (the app must not block on it). The file is not stored.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        kind: {
          type: 'string',
          enum: ['document', 'passport', 'selfie', 'address_proof'],
        },
      },
    },
  })
  analyzeKycFile(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: AnalyzeKycFileDto,
  ) {
    assertKycFile(file);
    return this.kycService.analyzeFile(file, dto.kind);
  }

  // ─── Receiver ───────────────────────────────────────────────────────────────

  @Post('ramp/receiver')
  @ApiOperation({
    summary: 'Create a BlindPay receiver',
    description:
      'country (BR, MX, AR ou CO; default BR) define o rail do receiver: moeda, método de payin e tipo de conta. CO pessoa física exige KYC enhanced.',
  })
  async createReceiver(
    @Body() dto: CreateReceiverDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.rampService.createReceiver({ ...dto, userId });
  }

  @Get('ramp/receiver')
  @ApiOperation({
    summary: 'Get receiver details',
    description:
      'Inclui as contas bancárias com `details` (dados bancários do próprio usuário, no formato da BlindPay) e as wallets.',
  })
  @COUNTRY_QUERY
  async getReceiver(
    @Query('userId') userId: string,
    @CurrentUser() user: { id: string },
    @Query('country') country?: string,
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return this.rampService.getReceiver(ownerId, country);
  }

  // ─── KYC ────────────────────────────────────────────────────────────────────

  @Get('ramp/receiver/kyc-status')
  @ApiOperation({
    summary: 'Get live KYC status from BlindPay',
    description:
      'Fetches kyc_status from BlindPay, persists it locally and returns the open RFI when there is one. This is the endpoint the app polls while KYC is pending.',
  })
  @COUNTRY_QUERY
  async getKycStatus(
    @Query('userId') userId: string,
    @CurrentUser() user: { id: string },
    @Query('country') country?: string,
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return this.kycService.getKycStatus(ownerId, country);
  }

  @Post('ramp/receiver/resubmit')
  @ApiOperation({
    summary: 'Redo KYC after a rejection',
    description:
      'BlindPay does not allow editing a rejected customer, so this creates a new one and re-registers the bank accounts (Pix, SPEI, Transfers or ACH COP) and blockchain wallet against it. The country cannot change. Only allowed while kycStatus is REJECTED.',
  })
  async resubmitReceiver(
    @Body() dto: ResubmitReceiverDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.kycService.resubmitReceiver({ ...dto, userId });
  }

  @Get('ramp/receiver/files/:item')
  @ApiOperation({
    summary: 'Temporary link to a file of the own KYC',
    description:
      'item: document_front, document_back, selfie, address_proof or source_of_funds. The file address comes from the customer at BlindPay, never from the app. The link lasts 1 hour. 404 KYC_FILE_NOT_FOUND when the KYC has no such file.',
  })
  @COUNTRY_QUERY
  async getKycFileLink(
    @Param('item') item: string,
    @Query('userId') userId: string,
    @CurrentUser() user: { id: string },
    @Query('country') country?: string,
  ) {
    if (!(KYC_FILE_ITEMS as readonly string[]).includes(item)) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'KYC_FILE_BAD_ITEM',
        message: `Item inválido. Use um destes: ${KYC_FILE_ITEMS.join(', ')}.`,
      });
    }
    const ownerId = await this.assertOwner(user.id, userId);
    return this.kycSituations.fileLink(ownerId, item as KycFileItem, country);
  }

  @Get('ramp/receiver/rfi')
  @ApiOperation({
    summary: 'Get the open Request for Information',
    description: 'Returns null when compliance has no pending request.',
  })
  @COUNTRY_QUERY
  async getRfi(
    @Query('userId') userId: string,
    @CurrentUser() user: { id: string },
    @Query('country') country?: string,
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return this.kycSituations.getInfoRequest(ownerId, country);
  }

  @Post('ramp/receiver/rfi')
  @ApiOperation({
    summary: 'Answer the open Request for Information',
    description:
      'Validates the answers against the requested fields before forwarding. Submission is single-shot — partial answers are not accepted by BlindPay.',
  })
  async submitRfi(
    @Body() dto: SubmitRfiDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.kycService.submitRfi(userId, dto.responses, dto.country);
  }

  // ─── Bank Accounts ──────────────────────────────────────────────────────────

  @Post('ramp/receiver/bank-accounts')
  @ApiOperation({
    summary: 'Add a bank account to a receiver',
    description:
      'Envie só o objeto do país do receiver: pixKey (BR), spei (MX), transfers (AR) ou achCop (CO).',
  })
  async createBankAccount(
    @Body() dto: CreateBankAccountDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.rampService.createBankAccount({ ...dto, userId });
  }

  @Get('ramp/receiver/bank-accounts')
  @ApiOperation({
    summary: 'List bank accounts for a receiver',
    description:
      'Contas não-Pix trazem `details` com os dados bancários do próprio usuário, no formato da BlindPay.',
  })
  @COUNTRY_QUERY
  async listBankAccounts(
    @Query('userId') userId: string,
    @CurrentUser() user: { id: string },
    @Query('country') country?: string,
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return this.rampService.listBankAccounts(ownerId, country);
  }

  // ─── Blockchain Wallets ─────────────────────────────────────────────────────

  @Post('ramp/receiver/wallets')
  @ApiOperation({ summary: 'Add a blockchain wallet to a receiver' })
  async createBlockchainWallet(
    @Body() dto: CreateBlockchainWalletDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertWalletOwner(
      user.id,
      dto.stellarAddress,
      dto.userId,
    );
    return this.rampService.createBlockchainWallet({ ...dto, userId });
  }

  @Get('ramp/receiver/wallet-compliance')
  @ApiOperation({ summary: 'Get the current Pix wallet declaration' })
  async getWalletCompliance(
    @Query('country') country: string,
    @Query('stellarAddress') stellarAddress: string,
    @Query('userId') claimedUserId: string | undefined,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertWalletOwner(
      user.id,
      stellarAddress,
      claimedUserId,
    );
    return this.rampService.getWalletCompliance(
      userId,
      country,
      stellarAddress,
    );
  }

  private async assertWalletOwner(
    privyId: string,
    address: string,
    claimedUserId?: string | null,
  ): Promise<string> {
    const addresses =
      await this.privyAuthService.getStellarWalletAddresses(privyId);
    const userId = await this.accountOwner.assertOwnership(
      addresses,
      claimedUserId,
    );
    if (!addresses.includes(address))
      throw new ForbiddenException(
        'Wallet does not belong to authenticated user',
      );
    return userId;
  }

  // ─── On-ramp ────────────────────────────────────────────────────────────────

  @Post('ramp/onramp/quote')
  @ApiOperation({
    summary: 'Get an on-ramp quote',
    description:
      'Valor em amountFiat (moeda do receiver; MXN/ARS/COP em múltiplos de 100) ou amountUsd. AR exige transfersPayer; CO exige psePayer.',
  })
  async getOnrampQuote(
    @Body() dto: OnrampQuoteDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.rampService.getOnrampQuote({ ...dto, userId });
  }

  @Post('ramp/onramp')
  @ApiOperation({
    summary: 'Create an on-ramp transaction',
    description:
      'Devolve paymentInstructions conforme o método do país (pix, spei, transfers ou pse). pixCode segue preenchido só em BR.',
  })
  async createOnramp(
    @Body() dto: CreateOnrampDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.rampService.createOnramp({ ...dto, userId });
  }

  @Get('ramp/capabilities')
  @ApiOperation({
    summary: 'Depósito e saque disponíveis em cada país para esta conta',
    description:
      'Por país: moeda, se o valor é só em unidades inteiras e, em cada sentido, as rotas configuradas com provedor, método, disponibilidade já resolvida para a conta, limites em dólar e o cadastro exigido. Muda sem versão nova do app.',
  })
  async getCapabilities(
    @Query('userId') userId: string,
    @CurrentUser() user: { id: string },
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return this.capabilities.listForUser(ownerId);
  }

  @Get('ramp/transactions')
  @ApiOperation({
    summary: 'List ramp transactions for a user',
    description:
      'Returns a sanitized, newest-first history of deposits and withdrawals (Pix, SPEI, Transfers, PSE). amountFiat is in fiatCurrency; amountBrl is only filled for BRL. Sensitive ramp payloads are not exposed.',
  })
  async listTransactions(@CurrentUser() user: { id: string }) {
    const userId = await this.assertOwner(user.id);
    return this.rampService.listTransactions(userId);
  }

  @Get('ramp/onramp/:id')
  @ApiOperation({ summary: 'Get on-ramp transaction details' })
  async getOnramp(
    @Param('id') id: string,
    @Query('userId') userId: string,
    @CurrentUser() user: { id: string },
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return this.rampService.getOnramp(id, ownerId);
  }

  @Post('ramp/onramp/:id/sync')
  @ApiOperation({
    summary: 'Sync on-ramp status from BlindPay',
    description:
      'Fetches the latest payin status directly from BlindPay and updates the local database. Useful when webhooks are not configured or in development.',
  })
  async syncOnramp(
    @Param('id') id: string,
    @Body('userId') userId: string,
    @CurrentUser() user: { id: string },
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return this.rampService.syncOnrampFromBlindPay(id, ownerId);
  }

  // ─── Off-ramp ───────────────────────────────────────────────────────────────

  @Post('ramp/offramp/quote')
  @ApiOperation({ summary: 'Get an off-ramp quote' })
  async getOfframpQuote(
    @Body() dto: OfframpQuoteDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.rampService.getOfframpQuote({ ...dto, userId });
  }

  @Post('ramp/offramp')
  @ApiOperation({ summary: 'Create an off-ramp transaction' })
  async createOfframp(
    @Body() dto: CreateOfframpDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.rampService.createOfframp({ ...dto, userId });
  }

  @Post('ramp/offramp/:id/delegation')
  @ApiOperation({
    summary: 'Refresh delegation XDR (when previous one expired)',
  })
  async refreshOfframpDelegation(
    @Param('id') id: string,
    @Body('userId') userId: string,
    @CurrentUser() user: { id: string },
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return this.rampService.refreshOfframpDelegation(id, ownerId);
  }

  @Post('ramp/offramp/:id/submit')
  @ApiOperation({ summary: 'Submit signed XDR for off-ramp' })
  async submitOfframp(
    @Param('id') id: string,
    @Body() dto: SubmitOfframpDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.rampService.submitOfframp(id, userId, { ...dto, userId });
  }

  @Get('ramp/offramp/:id')
  @ApiOperation({ summary: 'Get off-ramp transaction details' })
  async getOfframp(
    @Param('id') id: string,
    @Query('userId') userId: string,
    @CurrentUser() user: { id: string },
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return legacyStatus(await this.rampService.getOfframp(id, ownerId));
  }

  @Post('ramp/offramp/:id/sync')
  @ApiOperation({
    summary: 'Sync off-ramp status from BlindPay',
    description:
      'Fetches the latest payout status directly from BlindPay and updates the local database. Useful when webhooks are not configured or in development.',
  })
  async syncOfframp(
    @Param('id') id: string,
    @Body('userId') userId: string,
    @CurrentUser() user: { id: string },
  ) {
    const ownerId = await this.assertOwner(user.id, userId);
    return legacyStatus(
      await this.rampService.syncOfframpFromBlindPay(id, ownerId),
    );
  }

  /**
   * O dono local por tras do bearer. `claimedUserId` e o que o cliente mandou:
   * comparado, nunca usado como resposta.
   */
  private async assertOwner(
    privyUserId: string,
    claimedUserId?: string | null,
  ): Promise<string> {
    const verifiedStellarAddresses =
      await this.privyAuthService.getStellarWalletAddresses(privyUserId);
    return this.accountOwner.assertOwnership(
      verifiedStellarAddresses,
      claimedUserId,
    );
  }

  // ─── Webhook (public, Svix-verified) ────────────────────────────────────────

  @Public()
  @Post('webhooks/blindpay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'BlindPay webhook handler',
    description: 'Internal endpoint for BlindPay notifications.',
  })
  async handleBlindPayWebhook(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('svix-id') svixId: string,
    @Headers('svix-timestamp') svixTimestamp: string,
    @Headers('svix-signature') svixSignature: string,
    @Body() body: Record<string, unknown>,
  ) {
    this.verifyWebhookSignature(
      req.rawBody,
      svixId,
      svixTimestamp,
      svixSignature,
    );

    const event = body['webhook_event'] as string | undefined;
    // O provedor entrega de novo quando não recebe resposta: o aviso já
    // processado só recebe "recebido".
    const claim = await this.webhookEvents.claim(
      'blindpay',
      svixId,
      event,
      body['id'] as string | undefined,
    );
    if (!claim) {
      this.logger.log(`Aviso ${svixId} (${event}) repetido: ignorado`);
      return { received: true };
    }

    const trackingPayment = body['tracking_payment'] as
      | { step?: string | null; provider_status?: string | null }
      | null
      | undefined;
    if (event?.startsWith('payin.')) {
      await this.rampService.handlePayinWebhook(
        body['id'] as string,
        body['status'] as string,
        trackingPayment?.step,
        claim.id,
      );
    } else if (event?.startsWith('payout.')) {
      await this.rampService.handlePayoutWebhook(
        body['id'] as string,
        body['status'] as string,
        {
          paymentProviderStatus: trackingPayment?.provider_status,
          webhookEventId: claim.id,
        },
      );
    } else if (event === 'customer.new' || event === 'customer.update') {
      // Único aviso proativo de aprovação, rejeição ou abertura de RFI.
      // `id` aqui é o customer da BlindPay (`re_...`), não o id local.
      // A situação é lida na BlindPay, não no corpo do aviso.
      await this.kycService.applyWebhookStatus(body['id'] as string);
    }

    await this.webhookEvents.markProcessed(claim);
    return { received: true };
  }

  /**
   * BlindPay signs webhooks using the Svix scheme (svix-id/svix-timestamp/svix-signature
   * headers). Implementation follows BlindPay's own reference example verbatim
   * (blindpay.com/docs/learn/webhooks-verification) — do not swap this for a
   * generic "blindpay-signature" HMAC check, that header does not exist.
   */
  private verifyWebhookSignature(
    rawBody: Buffer | undefined,
    svixId: string,
    svixTimestamp: string,
    svixSignature: string,
  ) {
    const secret = this.config.get<string>('BLINDPAY_WEBHOOK_SECRET');
    if (!secret) {
      // Sem secret não há como distinguir a BlindPay de qualquer um na internet,
      // e este endpoint muda kyc_status e libera saque. Em produção isso é uma
      // porta aberta, então falha fechado; fora dela o bypass segue valendo para
      // não travar o desenvolvimento local, mas ruidosamente.
      if (this.config.get<string>('NODE_ENV') === 'production') {
        throw new UnauthorizedException('Webhook secret not configured');
      }
      this.logger.warn(
        'BLINDPAY_WEBHOOK_SECRET ausente — assinatura do webhook NÃO verificada',
      );
      return;
    }

    if (!svixId || !svixTimestamp || !svixSignature || !rawBody) {
      throw new UnauthorizedException('Missing webhook signature headers');
    }

    const toleranceInSeconds = 5 * 60;
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - Number(svixTimestamp)) > toleranceInSeconds) {
      throw new UnauthorizedException(
        'Webhook timestamp outside tolerance window',
      );
    }

    const signedContent = `${svixId}.${svixTimestamp}.${rawBody.toString('utf8')}`;
    const secretBytes = Buffer.from(secret.split('_')[1], 'base64');
    const expectedSignature = createHmac('sha256', secretBytes)
      .update(signedContent)
      .digest('base64');

    const signatures = svixSignature.split(' ').map((sig) => sig.split(',')[1]);
    const isValid = signatures.some((sig) => {
      try {
        return timingSafeEqual(
          Buffer.from(sig, 'base64'),
          Buffer.from(expectedSignature, 'base64'),
        );
      } catch {
        return false;
      }
    });

    if (!isValid) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
  }
}

/** O app das lojas não conhece "expirado": nas rotas de hoje, vira falha. */
function legacyStatus<T extends { status: RampStatus }>(
  row: T | null,
): T | null {
  return row ? { ...row, status: toLegacyRampStatus(row.status) } : row;
}

/**
 * Sem esses guards, um request sem arquivo estoura TypeError em `file.buffer`
 * e vira 500. Os limites são os mesmos que a BlindPay aplica (menores, no
 * tamanho) — falhar aqui poupa o round-trip e devolve uma mensagem que o
 * usuário entende.
 */
function assertKycFile(file: Express.Multer.File | undefined): void {
  if (!file?.buffer?.length) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'UPLOAD_MISSING_FILE',
      message: 'Nenhum arquivo foi enviado no campo "file".',
    });
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'UPLOAD_TOO_LARGE',
      message: `O arquivo excede o limite de ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB.`,
    });
  }
  if (!ALLOWED_UPLOAD_MIMES.includes(file.mimetype)) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'UPLOAD_BAD_TYPE',
      message: 'Formato não aceito. Envie uma imagem JPG ou PNG, ou um PDF.',
    });
  }
}
