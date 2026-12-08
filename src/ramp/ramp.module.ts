import { Module } from '@nestjs/common';
import { RampService } from './ramp.service';
import { RampKycService } from './kyc.service';
import { RampController } from './ramp.controller';
import { RampCapabilitiesService } from './ramp-capabilities.service';
import { RampCapabilitiesAdminController } from './ramp-capabilities.admin.controller';
import { RampOrdersService } from './ramp-orders.service';
import { RampOrdersController } from './ramp-orders.controller';
import { BlindPayRampProvider } from './providers/blindpay-ramp.provider';
import { RampTransitionsService } from './ramp-transitions.service';
import { RampWebhookEventsService } from './ramp-webhook-events.service';
import { BlindPayModule } from '../blindpay/blindpay.module';
import { WalletsModule } from '../wallets/wallets.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [AuthModule, BlindPayModule, WalletsModule, NotificationsModule],
  providers: [
    RampService,
    RampKycService,
    RampCapabilitiesService,
    RampOrdersService,
    BlindPayRampProvider,
    RampTransitionsService,
    RampWebhookEventsService,
  ],
  // A conciliação (jobs) confere depósito e saque pelas rotas neutras; o
  // lembrete do pedido de informação (jobs) usa o serviço do cadastro.
  exports: [RampOrdersService, RampKycService],
  controllers: [
    RampController,
    RampOrdersController,
    RampCapabilitiesAdminController,
  ],
})
export class RampModule {}
