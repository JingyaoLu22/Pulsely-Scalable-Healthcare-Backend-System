/**
 * PlatformModule (Ch 14): the KERNEL, i.e. the cross-cutting machinery the other
 * transports share: the token-bucket limiter, the problem+json chokepoint, route
 * metrics, the deprecation headers, the ops routes (/metrics, /panel, /exports,
 * FHIR), the v0 delegation and the GraphQL handler. It is built over the
 * container's OWN service instances (createV1({ services })), so /metrics and the
 * feature modules see the same alert inbox and the same stores.
 */
import { Module } from '@nestjs/common';
import { createV1, type V1Services } from '../v1/app.js';
import { AlertsModule } from '../modules/alerts/alerts.module.js';
import { AlertsService } from '../modules/alerts/alerts.service.js';
import { ClaimsModule } from '../modules/claims/claims.module.js';
import { ClaimService } from '../modules/claims/application/claim.service.js';
import { EncountersModule } from '../modules/encounters/encounters.module.js';
import { EncountersService } from '../modules/encounters/encounters.service.js';
import { OrdersModule } from '../modules/orders/orders.module.js';
import { OrdersService } from '../modules/orders/orders.service.js';
import { PatientsModule } from '../modules/patients/patients.module.js';
import { PatientsService } from '../modules/patients/patients.service.js';
import { SchedulingModule } from '../modules/scheduling/scheduling.module.js';
import { SchedulingService } from '../modules/scheduling/scheduling.service.js';
import { SearchModule } from '../modules/search/search.module.js';
import { SearchService } from '../modules/search/search.service.js';
import type { NormalisedOptions } from './core.module.js';
import { KERNEL, OPTIONS } from './tokens.js';

@Module({
  imports: [PatientsModule, SearchModule, EncountersModule, SchedulingModule, OrdersModule, AlertsModule, ClaimsModule],
  providers: [
    {
      provide: KERNEL,
      useFactory: (
        o: NormalisedOptions,
        patients: PatientsService,
        search: SearchService,
        encounters: EncountersService,
        scheduling: SchedulingService,
        orders: OrdersService,
        alerts: AlertsService,
        claims: ClaimService,
      ): V1Services => createV1({ ...o, services: { patients, search, encounters, scheduling, orders, alerts, claims } }).services,
      inject: [OPTIONS, PatientsService, SearchService, EncountersService, SchedulingService, OrdersService, AlertsService, ClaimService],
    },
  ],
  exports: [KERNEL],
})
export class PlatformModule {}
