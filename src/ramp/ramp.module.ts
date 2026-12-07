import { Module } from '@nestjs/common';
import { RampService } from './ramp.service';
import { RampKycService } from './kyc.service';
import { RampController } from './ramp.controller';
import { RampCapabilitiesService } from './ramp-capabilities.service';
import { RampCapabilitiesAdminController } from './ramp-capabilities.admin.controller';
import { BlindPayModule } from '../blindpay/blindpay.module';
import { WalletsModule } from '../wallets/wallets.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [AuthModule, BlindPayModule, WalletsModule, NotificationsModule],
  providers: [RampService, RampKycService, RampCapabilitiesService],
  controllers: [RampController, RampCapabilitiesAdminController],
})
export class RampModule {}
