import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../auth/privy/current-user.decorator';
import { AccountOwnerService } from '../auth/privy/account-owner.service';
import { PrivyAuthService } from '../auth/privy/privy-auth.service';
import { Public } from '../auth/privy/public.decorator';
import { isValidEtherfuseSignature } from '../etherfuse-api/etherfuse-webhook-signature';
import type {
  EtherfuseKycUpdated,
  EtherfuseOrderUpdated,
  EtherfusePaymentAccountUpdated,
} from '../etherfuse-api/etherfuse-api.types';
import { EtherfuseKycService } from './etherfuse-kyc.service';
import { RampOrdersService } from './ramp-orders.service';
import { RampWebhookEventsService } from './ramp-webhook-events.service';
import { EtherfuseKycSubmitDto } from './dto/etherfuse-kyc.dto';

/** Evento com mais de 1 hora é recusado (a Etherfuse tenta só por ~10 s). */
const WEBHOOK_WINDOW_MS = 60 * 60_000;
/** Relógio da Etherfuse um pouco à frente do nosso. */
const WEBHOOK_FUTURE_MS = 5 * 60_000;

/** Um segredo por tipo de aviso (uma inscrição por tipo na Etherfuse). */
const WEBHOOK_SECRET_KEYS: Record<string, string> = {
  orderUpdated: 'ETHERFUSE_WEBHOOK_SECRET_ORDER',
  kycUpdated: 'ETHERFUSE_WEBHOOK_SECRET_KYC',
  paymentAccountUpdated: 'ETHERFUSE_WEBHOOK_SECRET_PAYMENT_ACCOUNT',
};

/**
 * A Etherfuse no México (peça 1d): o cadastro dela, que só existe sobre o
 * cadastro do México aprovado na BlindPay, a página que abre a tela da
 * selfie, a chave pública do PigFi e os avisos. A situação sai na rota
 * neutra (`GET ramp/kyc/MX?provider=etherfuse`); depósito e saque, nas rotas
 * neutras com `provider: "etherfuse"`.
 */
@ApiTags('Ramp')
@Controller()
export class EtherfuseController {
  private readonly logger = new Logger(EtherfuseController.name);

  constructor(
    private readonly kyc: EtherfuseKycService,
    private readonly orders: RampOrdersService,
    private readonly webhookEvents: RampWebhookEventsService,
    private readonly config: ConfigService,
    private readonly accountOwner: AccountOwnerService,
    private readonly privyAuthService: PrivyAuthService,
  ) {}

  // ─── Cadastro ───────────────────────────────────────────────────────────────

  @Post('ramp/etherfuse/kyc')
  @ApiOperation({
    summary: 'Envia ou reenvia o cadastro da Etherfuse (México)',
    description:
      'RFC, profissão e comprovante; no reenvio, só o que a Etherfuse pediu. O resto vai por trás, do cadastro do México aprovado. Devolve a situação no formato neutro.',
  })
  async submit(
    @Body() dto: EtherfuseKycSubmitDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.kyc.submit(userId, dto);
  }

  @Get('ramp/etherfuse/occupations')
  @ApiOperation({
    summary: 'Profissões da Etherfuse',
    description:
      'O código e o nome em inglês, como a Etherfuse manda. A tradução fica no app.',
  })
  async occupations(
    @Query('userId') claimedUserId: string,
    @CurrentUser() user: { id: string },
  ) {
    await this.assertOwner(user.id, claimedUserId);
    return { occupations: await this.kyc.listOccupations() };
  }

  @Post('ramp/etherfuse/verification')
  @ApiOperation({
    summary: 'Endereço da tela da selfie',
    description:
      'Uso único, válido por 2 minutos. O app abre na janela interna; a página abre a tela da Etherfuse em espanhol.',
  })
  async verificationLink(
    @Body() body: { userId?: string },
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, body?.userId);
    return this.kyc.verificationLink(userId);
  }

  @Public()
  @Get('ramp/etherfuse/launch/:ticket')
  @ApiOperation({ summary: 'Página que abre a tela da selfie (uso único)' })
  async launch(@Param('ticket') ticket: string, @Res() res: Response) {
    const page = await this.kyc.launchPage(ticket);
    res
      .status(page ? 200 : 404)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        // A Etherfuse confere de onde veio o formulário pelo Origin.
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      })
      .send(page ?? EXPIRED_PAGE);
  }

  @Public()
  @Get('ramp/etherfuse/jwks.json')
  @ApiOperation({
    summary: 'Chave pública do PigFi para a tela da selfie',
    description: 'Registrada no painel da Etherfuse (Partner JWT).',
  })
  jwks() {
    return this.kyc.jwks();
  }

  // ─── Avisos ─────────────────────────────────────────────────────────────────

  @Public()
  @Post('webhooks/etherfuse')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Avisos da Etherfuse',
    description:
      'Pedido, cadastro e conta. Assinatura conferida com o segredo de cada tipo; o aviso repetido é ignorado; o de mais de 1 hora, recusado.',
  })
  async webhook(
    @Headers('x-signature') signature: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    const event = typeof body?.event === 'string' ? body.event : '';
    const secretKey = WEBHOOK_SECRET_KEYS[event];
    if (
      !secretKey ||
      !isValidEtherfuseSignature(
        body,
        this.config.get<string>(secretKey),
        signature,
      )
    ) {
      throw new UnauthorizedException('Invalid webhook signature');
    }

    const occurredAt =
      typeof body.occurredAt === 'string' ? Date.parse(body.occurredAt) : NaN;
    const age = Date.now() - occurredAt;
    if (
      !Number.isFinite(occurredAt) ||
      age > WEBHOOK_WINDOW_MS ||
      age < -WEBHOOK_FUTURE_MS
    ) {
      // 400: a Etherfuse não tenta de novo.
      throw new BadRequestException('Webhook outside the time window');
    }

    const eventId = typeof body.eventId === 'string' ? body.eventId : '';
    if (!eventId) throw new BadRequestException('Webhook without eventId');
    const claim = await this.webhookEvents.claim(
      'etherfuse',
      eventId,
      event,
      resourceOf(body),
    );
    if (!claim) {
      this.logger.log(`Aviso ${eventId} (${event}) repetido: ignorado`);
      return { received: true };
    }

    if (event === 'orderUpdated') {
      await this.orders.applyEtherfuseOrder(
        (body as unknown as EtherfuseOrderUpdated).order,
        claim.id ?? undefined,
      );
    } else if (event === 'kycUpdated') {
      // Mandar o próximo passo leva segundos (arquivos baixados e enviados), e
      // a Etherfuse pede resposta rápida: o envio segue depois da resposta. Se
      // falhar, a próxima consulta da situação manda de novo.
      const { organizationId } = body as unknown as EtherfuseKycUpdated;
      void this.kyc
        .onKycUpdated(organizationId)
        .catch((err: unknown) =>
          this.logger.warn(
            `Aviso ${eventId} (kycUpdated): ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    } else if (event === 'paymentAccountUpdated') {
      const update = body as unknown as EtherfusePaymentAccountUpdated;
      await this.kyc.onPaymentAccountUpdated(
        update.organizationId,
        update.paymentAccount,
      );
    }

    await this.webhookEvents.markProcessed(claim);
    return { received: true };
  }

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
}

function resourceOf(body: Record<string, unknown>): string | undefined {
  const order = body.order as { id?: string } | undefined;
  const account = body.paymentAccount as { id?: string } | undefined;
  return (
    order?.id ??
    account?.id ??
    (typeof body.organizationId === 'string' ? body.organizationId : undefined)
  );
}

const EXPIRED_PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PigFi</title></head>
<body style="font-family:sans-serif;padding:24px">
<p>Este link venceu. Volte ao PigFi e tente de novo.</p>
<p>Este enlace venció. Vuelve a PigFi e inténtalo de nuevo.</p>
</body></html>`;
