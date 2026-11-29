/** AlertsModule (Ch 14, plain-layered): the alert inbox. Exports AlertsService (Claims adapts it to its Notifier port). */
import { Module } from '@nestjs/common';
import { AlertsService } from './alerts.service.js';

@Module({
  providers: [{ provide: AlertsService, useFactory: () => new AlertsService() }],
  exports: [AlertsService],
})
export class AlertsModule {}
