import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { DefindexModule } from '../defindex/defindex.module';
import { GiftsModule } from '../gifts/gifts.module';
import { ReconciliationJob } from './reconciliation.job';
import { ApySyncJob } from './apy-sync.job';
import { PortfolioSnapshotJob } from './portfolio-snapshot.job';
import { ExpiredIntentsJob } from './expired-intents.job';
import { VaultSyncJob } from './vault-sync.job';
import { GiftReconciliationJob } from './gift-reconciliation.job';
import { GiftExpiryJob } from './gift-expiry.job';
import { AccountDeletionCleanupJob } from './account-deletion-cleanup.job';
import { ConversionRecoveryJob } from './conversion-recovery.job';
import { PricingModule } from '../pricing/pricing.module';
import { AccountDeletionModule } from '../account-deletion/account-deletion.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PushDispatchJob } from './push-dispatch.job';
import { PushReceiptsJob } from './push-receipts.job';
import { IncomingPaymentsJob } from './incoming-payments.job';
import { HorizonPaymentsClient } from './horizon-payments.client';
import { RampReconciliationJob } from './ramp-reconciliation.job';
import { KycReminderJob } from './kyc-reminder.job';
import { RampModule } from '../ramp/ramp.module';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    AccountDeletionModule,
    DefindexModule,
    GiftsModule,
    PricingModule,
    NotificationsModule,
    RampModule,
  ],
  providers: [
    ReconciliationJob,
    ApySyncJob,
    PortfolioSnapshotJob,
    ExpiredIntentsJob,
    VaultSyncJob,
    GiftReconciliationJob,
    GiftExpiryJob,
    AccountDeletionCleanupJob,
    ConversionRecoveryJob,
    PushDispatchJob,
    PushReceiptsJob,
    IncomingPaymentsJob,
    HorizonPaymentsClient,
    RampReconciliationJob,
    KycReminderJob,
  ],
})
export class JobsModule {}
