/**
 * The encounter ENTITY: Pulsely's private truth, not a wire format. Its lifecycle
 * (book brief): scheduled → arrived → in-progress → signed → billed. Ch 9 only
 * creates encounters; the transitions arrive with the encounter endpoints (Ch 10/16).
 */
import type { CreateEncounterRequest } from '../contracts/encounters.js';
import { newEncounterId, type EncounterId, type PatientId, type ProviderId } from './ids.js';

export type EncounterStatus = 'scheduled' | 'arrived' | 'in-progress' | 'signed' | 'billed';

export interface Encounter {
  readonly id: EncounterId;
  readonly patientId: PatientId;
  readonly providerId: ProviderId;
  readonly reason: string;
  readonly durationMinutes: number;
  readonly scheduledFor: Date;
  readonly status: EncounterStatus;
  readonly createdAt: Date;
  /** Internal: who created it. Never part of the response DTO. */
  readonly createdBy: ProviderId;
  /** Internal: optimistic-concurrency version (used from Ch 17). Never part of the response DTO. */
  readonly version: number;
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
    status: 'scheduled',
    createdAt: now,
    createdBy: provider,
    version: 1,
  };
}
