import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AdminActionsController } from './admin-actions.controller';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import { AdminAuditService } from './admin-audit.service';

/**
 * Registro das ações de administração. Global: os serviços que mudam um
 * estado pela administração informam o antes e o depois.
 */
@Global()
@Module({
  controllers: [AdminActionsController],
  providers: [
    AdminAuditService,
    { provide: APP_INTERCEPTOR, useClass: AdminAuditInterceptor },
  ],
  exports: [AdminAuditService],
})
export class AdminAuditModule {}
