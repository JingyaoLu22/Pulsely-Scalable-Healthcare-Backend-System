/**
 * DI tokens for what isn't a class (Ch 14 §4: interfaces and plain values have no
 * runtime identity, so the container finds them by a SYMBOL). The Claims ports'
 * tokens live with the ports (src/modules/claims/domain/ports.ts).
 */
export const CONFIG = Symbol('Config'); // the parsed environment (ConfigModule)
export const RUNTIME = Symbol('Runtime'); // options + closers (CoreModule)
export const OPTIONS = Symbol('V1Options'); // the runtime options, normalised (one clinical store, one inbox…)
export const PATIENT_DIRECTORY = Symbol('PatientDirectory'); // the patient directory PORT (Ch 19; v0's Store before)
export const CLINICAL_STORE = Symbol('ClinicalStore');
export const CLEARINGHOUSE_VENDOR = Symbol('ClearinghouseVendor');
export const CURSORS = Symbol('CursorCodec');
export const IDEMPOTENCY = Symbol('IdempotencyStore');
export const DEPRECATIONS = Symbol('DeprecationTracker');
export const WEBHOOK_RECEIVER = Symbol('WebhookReceiver');
export const CLOCK = Symbol('Clock');
export const SLOT_STORE = Symbol('SlotStore'); // the scheduling port (Ch 17)
export const ENCOUNTER_STORE = Symbol('EncounterStore'); // the encounter port (Ch 19)
export const LOG = Symbol('Log');
export const KERNEL = Symbol('Kernel'); // the platform: rate limiter, problem chokepoint, metrics, ops/v0 routes, GraphQL
