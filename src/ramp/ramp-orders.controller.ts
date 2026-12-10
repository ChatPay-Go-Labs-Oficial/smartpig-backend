import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/privy/current-user.decorator';
import { AccountOwnerService } from '../auth/privy/account-owner.service';
import { PrivyAuthService } from '../auth/privy/privy-auth.service';
import { RampOrdersService } from './ramp-orders.service';
import {
  CreateRampOrderDto,
  DepositQuoteDto,
  OwnedBodyDto,
  WithdrawalQuoteDto,
  WithdrawalSignatureDto,
} from './dto/ramp-orders.dto';

/**
 * Depósito e saque no formato neutro, iguais em todo país e provedor.
 *
 * Valores em unidades inteiras da moeda, como texto ("200.00"). A cotação
 * fica guardada no backend; a criação recebe só o id dela. Nenhum
 * identificador do provedor sai daqui. A conta vem do token, como nas
 * outras rotas de rampa.
 */
@ApiTags('Ramp')
@Controller('ramp')
export class RampOrdersController {
  constructor(
    private readonly orders: RampOrdersService,
    private readonly accountOwner: AccountOwnerService,
    private readonly privyAuthService: PrivyAuthService,
  ) {}

  // ─── Depósito ─────────────────────────────────────────────────────────────

  @Post('deposits/quote')
  @ApiOperation({
    summary: 'Cotação de depósito',
    description:
      'Quanto a pessoa paga, quanto chega na carteira, o câmbio, cada taxa, os limites e a validade. O país vai no pedido, e vale o cadastro aprovado dele.',
  })
  async quoteDeposit(
    @Body() dto: DepositQuoteDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.orders.quoteDeposit(userId, dto);
  }

  @Post('deposits')
  @ApiOperation({
    summary: 'Cria o depósito a partir de uma cotação',
    description:
      'Devolve as instruções de pagamento. Repetir com a mesma cotação devolve o mesmo depósito.',
  })
  async createDeposit(
    @Body() dto: CreateRampOrderDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.orders.createDeposit(userId, dto.quoteId);
  }

  @Get('deposits/:id')
  @ApiOperation({ summary: 'Situação de um depósito' })
  async getDeposit(
    @Param('id') id: string,
    @Query('userId') claimedUserId: string,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, claimedUserId);
    return this.orders.getDeposit(userId, id);
  }

  // ─── Saque ────────────────────────────────────────────────────────────────

  @Post('withdrawals/quote')
  @ApiOperation({
    summary: 'Cotação de saque',
    description:
      'Quanto sai da carteira, quanto chega na conta, o câmbio, cada taxa, os limites e a validade.',
  })
  async quoteWithdrawal(
    @Body() dto: WithdrawalQuoteDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.orders.quoteWithdrawal(userId, dto);
  }

  @Post('withdrawals')
  @ApiOperation({
    summary: 'Cria o saque a partir de uma cotação',
    description:
      'Devolve a autorização para assinar no aparelho e, se a carteira ainda não aceita o dólar digital, a transação que o libera.',
  })
  async createWithdrawal(
    @Body() dto: CreateRampOrderDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.orders.createWithdrawal(userId, dto.quoteId);
  }

  @Post('withdrawals/:id/signature')
  @ApiOperation({ summary: 'Envia a autorização assinada do saque' })
  async signWithdrawal(
    @Param('id') id: string,
    @Body() dto: WithdrawalSignatureDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.orders.signWithdrawal(userId, id, dto.signedXdr);
  }

  @Post('withdrawals/:id/refresh')
  @ApiOperation({
    summary: 'Renova a cotação e a autorização de um saque não assinado',
  })
  async refreshWithdrawal(
    @Param('id') id: string,
    @Body() dto: OwnedBodyDto,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, dto.userId);
    return this.orders.refreshWithdrawal(userId, id);
  }

  @Get('withdrawals/:id')
  @ApiOperation({ summary: 'Situação de um saque' })
  async getWithdrawal(
    @Param('id') id: string,
    @Query('userId') claimedUserId: string,
    @CurrentUser() user: { id: string },
  ) {
    const userId = await this.assertOwner(user.id, claimedUserId);
    return this.orders.getWithdrawal(userId, id);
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
