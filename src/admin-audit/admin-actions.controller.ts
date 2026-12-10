import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminOnly } from '../auth/privy/admin-only.decorator';
import { AdminAuditService } from './admin-audit.service';
import { ListAdminActionsDto } from './dto/list-admin-actions.dto';

/** Leitura do registro das ações de administração. */
@ApiTags('Admin')
@AdminOnly()
@Controller('admin/actions')
export class AdminActionsController {
  constructor(private readonly audit: AdminAuditService) {}

  @Get()
  @ApiOperation({
    summary: 'Ações de administração: quem, quando, o pedido e o resultado',
    description:
      'Os mais recentes primeiro. Ação sem resultado (outcome vazio) não ' +
      'terminou, ou o servidor caiu no meio dela.',
  })
  list(@Query() query: ListAdminActionsDto) {
    return this.audit.list(query);
  }
}
