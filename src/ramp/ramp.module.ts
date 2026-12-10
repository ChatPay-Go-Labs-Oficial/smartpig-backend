import { Module } from '@nestjs/common';
import { RampService } from './ramp.service';
import { RampKycService } from './kyc.service';
import { RampController } from './ramp.controller';
import { RampCapabilitiesService } from './ramp-capabilities.service';
import { RampTransactionsAdminController } from './ramp-transactions.admin.controller';
import { RampCapabilitiesAdminController } from './ramp-capabilities.admin.controller';
import { RampOrdersService } from './ramp-orders.service';
import { RampOrdersController } from './ramp-orders.controller';
import { BlindPayRampProvider } from './providers/blindpay-ramp.provider';
import { BlindPayKycProvider } from './providers/blindpay-kyc.provider';
import { KycSituationService } from './kyc-situation.service';
import { RampKycController } from './kyc.controller';
import { RampTransitionsService } from './ramp-transitions.service';
import { RampWebhookEventsService } from './ramp-webhook-events.service';
import { EtherfuseKycService } from './etherfuse-kyc.service';
import { EtherfuseRampProvider } from './providers/etherfuse-ramp.provider';
import { EtherfuseController } from './etherfuse.controller';
import { EtherfuseApiModule } from '../etherfuse-api/etherfuse-api.module';
import { BlindPayModule } from '../blindpay/blindpay.module';
import { WalletsModule } from '../wallets/wallets.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [
    AuthModule,
    BlindPayModule,
    WalletsModule,
    NotificationsModule,
    EtherfuseApiModule,
  ],
  providers: [
    RampService,
    RampKycService,
    RampCapabilitiesService,
    RampOrdersService,
    BlindPayRampProvider,
    BlindPayKycProvider,
    KycSituationService,
    RampTransitionsService,
    RampWebhookEventsService,
    EtherfuseKycService,
    EtherfuseRampProvider,
  ],
  // A conciliação (jobs) confere depósito e saque pelas rotas neutras; o
  // lembrete do pedido de informação (jobs) usa o serviço do cadastro.
  exports: [RampOrdersService, RampKycService],
  controllers: [
    RampController,
    RampOrdersController,
    RampKycController,
    RampCapabilitiesAdminController,
    RampTransactionsAdminController,
    EtherfuseController,
  ],
})
export class RampModule {}
