import { Body, Controller, Get, Param, Patch } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AdminOnly } from '../auth/privy/admin-only.decorator';
import { RampCapabilitiesService } from './ramp-capabilities.service';
import { UpdateRampRouteConfigDto } from './dto/ramp-capabilities.dto';

/**
 * Liga, desliga ou restringe depósito e saque por país, sem deploy.
 *
 * `@AdminOnly()` e não `@Admin()`: decidir quem pode depositar ou sacar não é
 * decisão de usuário logado.
 */
@ApiTags('Ramp (admin)')
@AdminOnly()
@Controller('admin/ramp/capabilities')
export class RampCapabilitiesAdminController {
  constructor(private readonly capabilities: RampCapabilitiesService) {}

  @Get()
  @ApiOperation({
    summary: 'Configuração de cada rota de rampa, com a lista de contas',
  })
  list() {
    return this.capabilities.listConfigs();
  }

  @Patch(':country/:direction/:provider')
  @ApiOperation({
    summary: 'Muda o estado, a lista de contas ou os limites de uma rota',
    description:
      'country: BR, MX, AR ou CO. direction: deposit ou withdraw. provider: ' +
      'blindpay. A rota precisa existir. allowedUserIds substitui a lista.',
  })
  @ApiResponse({ status: 400, description: 'Parâmetro ou corpo inválido.' })
  @ApiResponse({ status: 404, description: 'Rota não configurada.' })
  update(
    @Param('country') country: string,
    @Param('direction') direction: string,
    @Param('provider') provider: string,
    @Body() dto: UpdateRampRouteConfigDto,
  ) {
    return this.capabilities.updateConfig(country, direction, provider, dto);
  }
}
