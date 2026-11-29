/**
 * PatientsService (application, plain-layered per ADR-014): the care-team view of
 * the patient directory. Stateless: who is asking is an ARGUMENT, never a field
 * (a singleton holding "the current actor" leaks one clinician's patients to the
 * next request: labs/ch14/scope-drill.ts reproduces it).
 */
import type { Patient, Store } from '../../v0/store.js';
import type { Actor } from '../../v1/domain/actors.js';
import { PatientIdSchema, type PatientId } from '../../v1/domain/ids.js';
import { idOr404, notFound } from '../shared/errors.js';

/** Diacritics- and case-insensitive form for patient lookup ("jose" finds "José"). */
export const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

export class PatientsService {
  constructor(private readonly directory: Store) {}

  /** The patients on this clinician's care team. */
  visible(actor: Actor): Patient[] {
    return this.directory.listPatients().filter((p) => actor.careTeam.has(p.id));
  }

  /** One patient, or 404: not on your team reads exactly like nonexistent (existence is PHI). */
  get(actor: Actor, rawId: string): Patient {
    const id = idOr404(PatientIdSchema, rawId, 'patient');
    const p = this.directory.getPatient(id);
    if (!p || !actor.careTeam.has(id)) throw notFound('patient');
    return p;
  }

  /** May this clinician reference this patient in a write (an encounter, a booking)? */
  canReference(actor: Actor, id: PatientId): boolean {
    return Boolean(this.directory.getPatient(id)) && actor.careTeam.has(id);
  }
}
