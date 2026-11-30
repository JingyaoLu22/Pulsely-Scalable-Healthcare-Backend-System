/**
 * CoreModule (Ch 14): the cross-cutting providers every feature module borrows,
 * exported ONCE. The container builds them once (singletons) and, through
 * RuntimeResources, closes them on shutdown, after the HTTP drain (ADR-008).
 *
 *   forRoot()            production: RUNTIME = buildRuntime(CONFIG), a useFactory
 *   fromOptions(o)       tests: the same graph over a test fixture's options
 */
import { Global, Inject, Injectable, Module, type DynamicModule, type OnApplicationShutdown, type Provider } from '@nestjs/common';
import { createClearinghouse } from '../v1/clearinghouse.js';
import { createClinicalStore } from '../v1/clinical-store.js';
import { CursorCodec } from '../v1/cursor.js';
import { DeprecationTracker } from '../v1/deprecations.js';
import type { Config } from '../v1/env.js';
import { IdempotencyStore } from '../v1/idempotency.js';
import { buildRuntime, type Closer, type Runtime } from '../v1/bootstrap.js';
import type { V1ServerOptions } from '../v1/server.js';
import { ClaimWebhookInbox } from '../v1/webhooks.js';
import { systemClock } from '../modules/shared/clock.js';
import type { WebhookReceiver } from '../modules/claims/http/webhook-intake.js';
import { InMemorySlotStore, type SlotStore } from '../modules/scheduling/slot-store.js';
import { InMemoryEncounterStore, type EncounterStore } from '../modules/encounters/encounter-store.js';
import { InMemoryPatientDirectory, type PatientDirectory } from '../modules/patients/patient-directory.js';
import {
  CLEARINGHOUSE_VENDOR,
  CLINICAL_STORE,
  CLOCK,
  CONFIG,
  CURSORS,
  DEPRECATIONS,
  IDEMPOTENCY,
  LOG,
  OPTIONS,
  PATIENT_DIRECTORY,
  RUNTIME,
  SLOT_STORE,
  ENCOUNTER_STORE,
  WEBHOOK_RECEIVER,
} from './tokens.js';

/** The runtime as the container holds it: complete in production (buildRuntime), partial over a test fixture. */
export type RuntimeHandle = Pick<Runtime, 'options' | 'closers' | 'always'> & Partial<Pick<Runtime, 'config' | 'attachLifecycle' | 'hasDb'>>;

/** One instance of each shared thing: the kernel and the feature modules must see the SAME store, inbox, tracker. */
export type NormalisedOptions = V1ServerOptions & Required<Pick<V1ServerOptions, 'clinical' | 'clearinghouse' | 'cursors' | 'idempotency'>> & { deprecations: DeprecationTracker };

function normalise(o: V1ServerOptions): NormalisedOptions {
  const clinical = o.clinical ?? createClinicalStore();
  return {
    ...o,
    clinical,
    clearinghouse: o.clearinghouse ?? createClearinghouse(),
    cursors: o.cursors ?? CursorCodec.ephemeral(),
    idempotency: o.idempotency ?? new IdempotencyStore(),
    deprecations: o.deprecations ?? new DeprecationTracker(),
    ...(o.webhooks
      ? { webhooks: { ...o.webhooks, inbox: o.webhooks.inbox ?? new ClaimWebhookInbox(clinical, { postingLatencyMs: o.webhooks.postingLatencyMs ?? 0, log: o.log }) } }
      : {}),
  };
}

/** Owns "close all the things" (book §1's missing owner): runs the runtime's closers in order. */
@Injectable()
export class RuntimeResources implements OnApplicationShutdown {
  constructor(@Inject(RUNTIME) private readonly rt: RuntimeHandle) {}
  async onApplicationShutdown(): Promise<void> {
    for (const c of this.rt.closers) {
      try {
        await c.close();
      } catch (err) {
        this.rt.always(`[shutdown] closing ${c.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

const derived: Provider[] = [
  { provide: OPTIONS, useFactory: (rt: RuntimeHandle) => normalise(rt.options), inject: [RUNTIME] },
  { provide: PATIENT_DIRECTORY, useFactory: (o: NormalisedOptions): PatientDirectory => o.patientDirectory ?? new InMemoryPatientDirectory(o.store), inject: [OPTIONS] },
  { provide: CLINICAL_STORE, useFactory: (o: NormalisedOptions) => o.clinical, inject: [OPTIONS] },
  { provide: CLEARINGHOUSE_VENDOR, useFactory: (o: NormalisedOptions) => o.clearinghouse, inject: [OPTIONS] },
  { provide: CURSORS, useFactory: (o: NormalisedOptions) => o.cursors, inject: [OPTIONS] },
  { provide: IDEMPOTENCY, useFactory: (o: NormalisedOptions) => o.idempotency, inject: [OPTIONS] },
  { provide: DEPRECATIONS, useFactory: (o: NormalisedOptions) => o.deprecations, inject: [OPTIONS] },
  {
    provide: WEBHOOK_RECEIVER,
    useFactory: (o: NormalisedOptions): WebhookReceiver | null => (o.webhooks?.inbox ? { secrets: o.webhooks.clearinghouse, inbox: o.webhooks.inbox, log: o.log } : null),
    inject: [OPTIONS],
  },
  { provide: LOG, useFactory: (o: NormalisedOptions) => o.log, inject: [OPTIONS] },
  { provide: SLOT_STORE, useFactory: (o: NormalisedOptions): SlotStore => o.slotStore ?? new InMemorySlotStore(o.clinical), inject: [OPTIONS] },
  { provide: ENCOUNTER_STORE, useFactory: (o: NormalisedOptions): EncounterStore => o.encounterStore ?? new InMemoryEncounterStore(o.clinical), inject: [OPTIONS] },
  { provide: CLOCK, useValue: systemClock },
  RuntimeResources,
];
const exported = [SLOT_STORE, ENCOUNTER_STORE, OPTIONS, PATIENT_DIRECTORY, CLINICAL_STORE, CLEARINGHOUSE_VENDOR, CURSORS, IDEMPOTENCY, DEPRECATIONS, WEBHOOK_RECEIVER, LOG, CLOCK, RUNTIME];

@Global()
@Module({})
export class CoreModule {
  /** Production: the runtime is built from the validated CONFIG (ConfigModule must be imported too). */
  static forRoot(): DynamicModule {
    return {
      module: CoreModule,
      providers: [{ provide: RUNTIME, useFactory: (c: Config): RuntimeHandle => buildRuntime(c), inject: [CONFIG] }, ...derived],
      exports: exported,
    };
  }
  /** Tests and labs: the same graph over prepared options. */
  static fromOptions(options: V1ServerOptions, closers: Closer[] = []): DynamicModule {
    const handle: RuntimeHandle = { options, closers, always: options.log };
    return { module: CoreModule, providers: [{ provide: RUNTIME, useValue: handle }, ...derived], exports: exported };
  }
}
