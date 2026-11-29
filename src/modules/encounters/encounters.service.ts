/**
 * EncountersService (application, plain-layered per ADR-014). Owns the encounter
 * lifecycle the HTTP adapters drive: schedule, replace (optimistic concurrency is
 * checked by the adapter, which speaks ETags), sign, and (for the Claims module,
 * through its EncounterLedger port) find + markBilled.
 *
 * Stateless singleton: the actor and the clock reading are arguments.
 */
import { ProblemError } from '../../lib/problem.js';
import type { ClinicalStore } from '../../v1/clinical-store.js';
import type { CreateEncounterRequest, ReplaceEncounterRequest } from '../../v1/contracts/encounters.js';
import type { Actor } from '../../v1/domain/actors.js';
import { isLocked, markBilled, replaceEncounter, scheduleEncounter, signEncounter, type Encounter } from '../../v1/domain/encounters.js';
import { EncounterIdSchema, type EncounterId, type PatientId } from '../../v1/domain/ids.js';
import type { Clock } from '../shared/clock.js';
import { idOr404, notFound, unknownRef } from '../shared/errors.js';
import type { PatientsService } from '../patients/patients.service.js';

export class EncountersService {
  constructor(
    private readonly store: ClinicalStore,
    private readonly patients: PatientsService,
    private readonly clock: Clock,
  ) {}

  list(actor: Actor, patientId: PatientId | undefined): Encounter[] {
    return this.store.listEncounters().filter((e) => actor.careTeam.has(e.patientId) && (patientId === undefined || e.patientId === patientId));
  }

  /** One encounter, or 404: not on your team reads exactly like nonexistent. */
  visible(actor: Actor, rawId: string): Encounter {
    const e = this.store.getEncounter(idOr404(EncounterIdSchema, rawId, 'encounter'));
    if (!e || !actor.careTeam.has(e.patientId)) throw notFound('encounter');
    return e;
  }

  schedule(actor: Actor, input: CreateEncounterRequest): Encounter {
    if (!this.patients.canReference(actor, input.patientId)) throw unknownRef('patientId', 'unknown_patient', 'no such patient'); // off-team reads exactly like nonexistent
    const e = scheduleEncounter(input, actor.providerId, this.clock.now());
    this.store.addEncounter(e);
    return e;
  }

  /** PUT semantics (the adapter has already checked If-Match). A signed note is locked: 409 unless nothing would change. */
  replace(e: Encounter, input: ReplaceEncounterRequest): Encounter {
    const updated = replaceEncounter(e, input, this.clock.now());
    if (updated === e) return e; // a no-op replacement is fine even on a signed note
    if (isLocked(e)) throw new ProblemError('encounter-signed', 'a signed note is a legal record and is not edited in place (addenda: Ch 16)');
    this.store.saveEncounter(updated);
    return updated;
  }

  /** Sign the note (the adapter has already checked If-Match: you sign the version you read). */
  sign(actor: Actor, e: Encounter): Encounter {
    const r = signEncounter(e, actor.providerId, this.clock.now());
    if (r === 'not-rendering-provider') throw new ProblemError('forbidden', 'only the rendering provider may sign this note');
    if (r === 'already-signed') throw new ProblemError('encounter-signed', `the encounter is already ${e.status}`);
    this.store.saveEncounter(r);
    return r;
  }

  // ── for other modules (exported by EncountersModule; Claims adapts them to its EncounterLedger port) ──
  find(id: EncounterId): Encounter | undefined {
    return this.store.getEncounter(id);
  }
  markBilled(id: EncounterId): void {
    const e = this.store.getEncounter(id);
    if (!e) return;
    const billed = markBilled(e, this.clock.now());
    if (billed !== e) this.store.saveEncounter(billed);
  }
}
