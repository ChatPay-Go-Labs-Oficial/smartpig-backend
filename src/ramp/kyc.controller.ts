import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/privy/current-user.decorator';
import { AccountOwnerService } from '../auth/privy/account-owner.service';
import { PrivyAuthService } from '../auth/privy/privy-auth.service';
import { KycSituationService } from './kyc-situation.service';

/**
 * O cadastro em formato neutro (peça 1c), igual em todo país e provedor. Só
 * códigos: os textos ficam no app. Criar, reenviar e responder ao pedido de
 * informação seguem nas rotas de hoje (`ramp/receiver/...`), com o país. A
 * conta vem do token, como nas outras rotas de rampa.
 */
@ApiTags('Ramp')
@Controller('ramp')
export class RampKycController {
  constructor(
    private readonly situations: KycSituationService,
    private readonly accountOwner: AccountOwnerService,
    private readonly privyAuthService: PrivyAuthService,
  ) {}

  @Get('kyc')
  @ApiOperation({
    summary: 'Cadastros da conta em todos os países',
    description:
      'A última situação guardada de cada cadastro, sem consultar o provedor: é o que a troca de país mostra.',
  })
  async listSituations(
    @Query('userId') claimedUserId: string,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, claimedUserId);
    return this.situations.listSituations(userId);
  }

  @Get('kyc/:country')
  @ApiOperation({
    summary: 'Situação do cadastro num país',
    description:
      'Consulta o provedor na hora: not_started, incomplete (com o que falta), in_review (também o pedido de informação respondido), approved, rejected (fix, redo ou final) ou info_requested (prazo e suspensão). Junto: provedor, data do último envio e se pode reenviar. Com provider=etherfuse (só MX), o cadastro da Etherfuse.',
  })
  async getSituation(
    @Param('country') country: string,
    @Query('userId') claimedUserId: string,
    @Query('provider') provider: string | undefined,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, claimedUserId);
    return this.situations.getSituation(userId, country, provider);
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
