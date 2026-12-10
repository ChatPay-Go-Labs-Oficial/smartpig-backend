import {
  BadRequestException,
  Controller,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RampDirection } from '@prisma/client';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { AdminOnly } from '../auth/privy/admin-only.decorator';
import { RampOrdersService } from './ramp-orders.service';

/**
 * Intervenção do time sobre um depósito ou saque. Não muda estado à mão: pede
 * ao provedor o estado de agora e aplica pela regra de sempre, com a trilha.
 */
@ApiTags('Ramp (admin)')
@AdminOnly()
@Controller('admin/ramp/transactions')
export class RampTransactionsAdminController {
  constructor(
    private readonly orders: RampOrdersService,
    private readonly audit: AdminAuditService,
  ) {}

  @Post(':direction/:id/reconcile')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Confere agora uma operação com o provedor',
    description:
      'direction: deposit ou withdraw. A mesma conferência da rotina de ' +
      'conciliação, também para operação em estado final. A mudança, se ' +
      'houver, entra na trilha com a origem MANUAL. Pede o cabeçalho ' +
      'x-admin-actor.',
  })
  @ApiResponse({ status: 404, description: 'Operação não encontrada.' })
  @ApiResponse({
    status: 409,
    description: 'A operação ainda não chegou ao provedor.',
  })
  async reconcile(
    @Param('direction') direction: string,
    @Param('id') id: string,
  ) {
    const result = await this.orders.reconcileManually(
      parseDirection(direction),
      id,
      this.audit.currentActionId(),
    );
    this.audit.recordChange(
      { status: result.before },
      { status: result.after, atProvider: result.atProvider },
    );
    return result;
  }
}

function parseDirection(raw: string): RampDirection {
  switch (raw?.trim().toLowerCase()) {
    case 'deposit':
      return RampDirection.DEPOSIT;
    case 'withdraw':
      return RampDirection.WITHDRAW;
    default:
      throw new BadRequestException(
        'direction deve ser "deposit" ou "withdraw"',
      );
  }
}
