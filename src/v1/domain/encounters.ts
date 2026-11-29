/**
 * The encounter ENTITY: Pulsely's private truth, not a wire format. Its lifecycle
 * (book brief): scheduled → arrived → in-progress → signed → billed. Ch 9 creates
 * encounters; Ch 10 lets clinicians REPLACE the editable fields (incl. the note)
 * under optimistic concurrency: `version` is the ETag. Ch 14 adds the two
 * transitions billing depends on: SIGN (the rendering provider attests the note;
 * from then on it is locked) and BILLED (the first claim was submitted).
 * arrived / in-progress (check-in, rooming) are still not modelled: Ch 16.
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
  /** Ch 14: when the rendering provider signed the note (null until then). */
  readonly signedAt: Date | null;
}

/** States a note can still be signed from. */
export const SIGNABLE: ReadonlySet<EncounterStatus> = new Set(['scheduled', 'arrived', 'in-progress']);
/** A signed (or billed) note is a legal record: it is not edited in place (addenda: Ch 16). */
export const isLocked = (e: Encounter): boolean => e.status === 'signed' || e.status === 'billed';
/** Signed-before-billed: only an attested encounter can be billed (book Ch 14 §1). */
export const isBillable = (e: Encounter): boolean => e.status === 'signed' || e.status === 'billed';

/** Why a sign attempt cannot apply (the adapter maps each to HTTP). */
export type SignRefusal = 'not-rendering-provider' | 'already-signed';

/**
 * Sign the note. Only the rendering provider attests their own note (a covering
 * colleague can read it, not sign it). Signing is a new version: whoever signs
 * must have read THIS version (the adapter enforces If-Match).
 */
export function signEncounter(e: Encounter, by: ProviderId, now: Date): Encounter | SignRefusal {
  if (e.providerId !== by) return 'not-rendering-provider';
  if (!SIGNABLE.has(e.status)) return 'already-signed';
  return { ...e, status: 'signed', signedAt: now, updatedAt: now, version: e.version + 1 };
}

/** The first submitted claim moves a signed encounter to billed; later claims (more lines) change nothing. */
export function markBilled(e: Encounter, now: Date): Encounter {
  return e.status === 'signed' ? { ...e, status: 'billed', updatedAt: now, version: e.version + 1 } : e;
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
    signedAt: null,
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
