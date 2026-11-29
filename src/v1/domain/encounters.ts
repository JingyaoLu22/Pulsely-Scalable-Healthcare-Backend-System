/**
 * The encounter ENTITY: Pulsely's private truth, not a wire format. Its lifecycle
 * (book brief): scheduled → arrived → in-progress → signed → billed. Ch 9 creates
 * encounters; Ch 10 lets clinicians REPLACE the editable fields (incl. the note)
 * under optimistic concurrency: `version` is the ETag. Status transitions: Ch 16+.
 */
import type { CreateEncounterRequest, ReplaceEncounterRequest } from '../contracts/encounters.js';
import { newEncounterId, type EncounterId, type PatientId, type ProviderId } from './ids.js';
import type { OrderId } from './orders.js';

export type EncounterStatus = 'scheduled' | 'arrived' | 'in-progress' | 'signed' | 'billed';

export interface Encounter {
  readonly id: EncounterId;
  readonly patientId: PatientId;
  readonly providerId: ProviderId;
  readonly reason: string;
  readonly durationMinutes: number;
  readonly scheduledFor: Date;
  /** The clinical note (PHI). Edited concurrently by the care team: guarded by If-Match. */
  readonly note: string;
  readonly status: EncounterStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** Internal: who created it. Never part of the response DTO. */
  readonly createdBy: ProviderId;
  /** Optimistic-concurrency version (Ch 10): exposed only as the ETag `"v<version>"`, never as a field. */
  readonly version: number;
  /** Ch 12: the lab order this visit reviews (the worklist shows its result). Internal: not in the REST DTO. */
  readonly labOrderId: OrderId | null;
}

/** Only a PARSED request can become an encounter: the parameter type is the gate's output. */
export function scheduleEncounter(input: CreateEncounterRequest, provider: ProviderId, now: Date): Encounter {
  return {
    id: newEncounterId(),
    patientId: input.patientId,
    providerId: provider,
    reason: input.reason,
    durationMinutes: input.durationMinutes,
    scheduledFor: new Date(input.scheduledFor),
    note: '',
    status: 'scheduled',
    createdAt: now,
    updatedAt: now,
    createdBy: provider,
    version: 1,
    labOrderId: null,
  };
}

/** Would this replacement leave the editable state exactly as it is? */
export function isNoOpReplacement(e: Encounter, input: ReplaceEncounterRequest): boolean {
  return (
    e.reason === input.reason &&
    e.durationMinutes === input.durationMinutes &&
    e.scheduledFor.getTime() === new Date(input.scheduledFor).getTime() &&
    e.note === input.note
  );
}

/**
 * PUT semantics: the editable representation is REPLACED as a whole, and the
 * version moves on. Idempotency is EARNED here (Ch 10 §3): replacing a state with
 * itself changes nothing, not even the version, so N identical PUTs leave the
 * encounter exactly where 1 did (same ETag, same updatedAt).
 */
export function replaceEncounter(e: Encounter, input: ReplaceEncounterRequest, now: Date): Encounter {
  if (isNoOpReplacement(e, input)) return e;
  return {
    ...e,
    reason: input.reason,
    durationMinutes: input.durationMinutes,
    scheduledFor: new Date(input.scheduledFor),
    note: input.note,
    updatedAt: now,
    version: e.version + 1,
  };
}
