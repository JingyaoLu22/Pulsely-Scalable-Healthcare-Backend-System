/**
 * PatientsService (application, plain-layered per ADR-014): the care-team view of
 * the patient directory. Stateless: who is asking is an ARGUMENT, never a field
 * (a singleton holding "the current actor" leaks one clinician's patients to the
 * next request: labs/ch14/scope-drill.ts reproduces it).
 *
 * Async since Ch 19: the directory is a port with a Postgres adapter.
 */
import type { Patient } from '../../v0/store.js';
import type { Actor } from '../../v1/domain/actors.js';
import { PatientIdSchema, type PatientId } from '../../v1/domain/ids.js';
import { idOr404, notFound } from '../shared/errors.js';
import type { PatientDirectory } from './patient-directory.js';

/** Diacritics- and case-insensitive form for patient lookup ("jose" finds "José"). */
export const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

export class PatientsService {
  constructor(private readonly directory: PatientDirectory) {}

  /** The patients on this clinician's care team. */
  visible(actor: Actor): Promise<Patient[]> {
    return this.directory.many(actor.careTeam);
  }

  /** One patient, or 404: not on your team reads exactly like nonexistent (existence is PHI). */
  async get(actor: Actor, rawId: string): Promise<Patient> {
    const id = idOr404(PatientIdSchema, rawId, 'patient');
    if (!actor.careTeam.has(id)) throw notFound('patient'); // decided before any lookup: no timing difference
    const p = await this.directory.get(id);
    if (!p) throw notFound('patient');
    return p;
  }

  /** May this clinician reference this patient in a write (an encounter, a booking)? */
  async canReference(actor: Actor, id: PatientId): Promise<boolean> {
    return actor.careTeam.has(id) && Boolean(await this.directory.get(id));
  }
}
