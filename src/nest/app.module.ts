/**
 * Pulsely's Nest application (Ch 14). The module graph IS the architecture diagram
 * (docs/chapters/chapter-14.md §4 draws it):
 *
 *   ConfigModule (fail-fast env) → CoreModule (runtime, shared stores, shutdown)
 *   Patients ← Search · Encounters · Scheduling         (plain-layered)
 *   Orders · Alerts                                      (plain-layered)
 *   Claims (hexagonal: 4 ports) ← Encounters, Alerts
 *   Platform (the kernel) ← every service-exporting module
 *   Worklist (GraphQL) ← Platform;  Ops (catch-all, LAST) ← Platform
 *
 * The request pipeline, in Nest's fixed slot order:
 *   middleware   request-id → helmet → cors → access log   (Ch 13's links, unchanged)
 *   guards       RateLimitGuard → AuthGuard (@Roles) → NegotiationGuard
 *   pipes        @ValidQuery (400) · @JsonBody / @RawBody (413 / 415 / 400 / 422)
 *   controller   a thin inbound adapter over a use case (src/modules/*)
 *   filter       ProblemFilter → the shared problem+json chokepoint
 */
import { Inject, Module, type DynamicModule, type MiddlewareConsumer, type NestModule, type Provider } from '@nestjs/common';
import type { Config } from '../v1/env.js';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { V1ServerOptions } from '../v1/server.js';
import type { V1Services } from '../v1/app.js';
import type { Closer } from '../v1/bootstrap.js';
import { crossCuttingLinks } from '../express/app.js';
import { AlertsModule } from '../modules/alerts/alerts.module.js';
import { ClaimsModule } from '../modules/claims/claims.module.js';
import { EncountersModule } from '../modules/encounters/encounters.module.js';
import { OrdersModule } from '../modules/orders/orders.module.js';
import { PatientsModule } from '../modules/patients/patients.module.js';
import { SchedulingModule } from '../modules/scheduling/scheduling.module.js';
import { SearchModule } from '../modules/search/search.module.js';
import { WorklistModule } from '../modules/worklist/worklist.module.js';
import { ConfigModule } from './config.module.js';
import { CoreModule, type NormalisedOptions } from './core.module.js';
import { AuthGuard, NegotiationGuard, RateLimitGuard } from './http/guards.js';
import { ProblemFilter } from './http/problem.filter.js';
import { OpsModule } from './ops.module.js';
import { PlatformModule } from './platform.module.js';
import { CONFIG, KERNEL, OPTIONS } from './tokens.js';

export interface NestAppOptions {
  corsOrigins?: readonly string[];
}

const FEATURES = [PatientsModule, SearchModule, EncountersModule, SchedulingModule, OrdersModule, AlertsModule, ClaimsModule, PlatformModule, WorklistModule, OpsModule];

@Module({})
export class AppModule implements NestModule {
  constructor(
    @Inject(OPTIONS) private readonly o: NormalisedOptions,
    @Inject(KERNEL) private readonly kernel: V1Services,
    @Inject('NEST_APP_OPTIONS') private readonly x: NestAppOptions,
  ) {}

  /** The middleware slot: the Ch 13 links that run on the raw request, in Ch 13's order. */
  configure(consumer: MiddlewareConsumer): void {
    const { requestContext, securityHeaders, cors, accessLog } = crossCuttingLinks(this.o, this.kernel, this.x.corsOrigins ? { corsOrigins: this.x.corsOrigins } : {});
    consumer.apply(requestContext, securityHeaders, cors, accessLog).forRoutes('{*path}');
  }

  private static wire(core: DynamicModule, appOptions: Provider, extra: DynamicModule[] = []): DynamicModule {
    return {
      module: AppModule,
      imports: [...extra, core, ...FEATURES],
      providers: [
        // global guards run in THIS order: the order is the security control (Ch 13 §3, Ch 14 §4)
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: NegotiationGuard },
        { provide: APP_FILTER, useClass: ProblemFilter },
        appOptions,
      ],
    };
  }

  /** Production: env → ConfigModule (fail-fast) → CoreModule.forRoot(). */
  static forRoot(): DynamicModule {
    const fromConfig: Provider = { provide: 'NEST_APP_OPTIONS', useFactory: (c: Config): NestAppOptions => ({ corsOrigins: c.PULSELY_CORS_ORIGINS }), inject: [CONFIG] };
    return AppModule.wire(CoreModule.forRoot(), fromConfig, [ConfigModule.forRoot()]);
  }
  /** Tests and labs: the same graph over prepared options. */
  static fromOptions(options: V1ServerOptions, x: NestAppOptions = {}, closers: Closer[] = []): DynamicModule {
    return AppModule.wire(CoreModule.fromOptions(options, closers), { provide: 'NEST_APP_OPTIONS', useValue: x });
  }
}
