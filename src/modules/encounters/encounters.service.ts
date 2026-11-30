/**
 * EncountersService (application, plain-layered per ADR-014). Owns the encounter
 * lifecycle the HTTP adapters drive: schedule, replace (optimistic concurrency is
 * checked by the adapter, which speaks ETags, AND by the store's compare-and-swap since
 * Ch 19: between the adapter's read and the write there are awaits, and another instance),
 * sign, and (for the Claims module, through its EncounterLedger port) find + markBilled.
 *
 * Stateless singleton: the actor and the clock reading are arguments.
 */
import { ProblemError } from '../../lib/problem.js';
import type { CreateEncounterRequest, ReplaceEncounterRequest } from '../../v1/contracts/encounters.js';
import type { KeyTuple } from '../../v1/cursor.js';
import type { Actor } from '../../v1/domain/actors.js';
import { isLocked, markBilled, replaceEncounter, scheduleEncounter, signEncounter, type Encounter } from '../../v1/domain/encounters.js';
import { EncounterIdSchema, type EncounterId, type PatientId } from '../../v1/domain/ids.js';
import type { Clock } from '../shared/clock.js';
import { idOr404, notFound, unknownRef } from '../shared/errors.js';
import type { PatientsService } from '../patients/patients.service.js';
import type { EncounterOrder, EncounterStore } from './encounter-store.js';

/** The write lost a race with another writer (another request, another instance): the caller's If-Match is stale. */
const changedSinceRead = () => new ProblemError('precondition-failed', 'the encounter changed since you read it; re-read, merge, retry');

export class EncountersService {
  constructor(
    private readonly store: EncounterStore,
    private readonly patients: PatientsService,
    private readonly clock: Clock,
  ) {}

  /** One page of the encounters this clinician may see (all of the care team's, or one patient's). */
  page(actor: Actor, q: { patientId: PatientId | undefined; text?: string | undefined; order: EncounterOrder; after: KeyTuple | undefined; limit: number }): Promise<{ items: Encounter[]; hasMore: boolean }> {
    const patients = q.patientId === undefined ? [...actor.careTeam] : actor.careTeam.has(q.patientId) ? [q.patientId] : [];
    // the care-team scope is applied in the SAME query as the search: a search can never return a chart the list wouldn't
    return this.store.page({ patients, text: q.text, order: q.order, after: q.after, limit: q.limit });
  }

  /** One encounter, or 404: not on your team reads exactly like nonexistent. */
  async visible(actor: Actor, rawId: string): Promise<Encounter> {
    const e = await this.store.get(idOr404(EncounterIdSchema, rawId, 'encounter'));
    if (!e || !actor.careTeam.has(e.patientId)) throw notFound('encounter');
    return e;
  }

  async schedule(actor: Actor, input: CreateEncounterRequest): Promise<Encounter> {
    if (!(await this.patients.canReference(actor, input.patientId))) throw unknownRef('patientId', 'unknown_patient', 'no such patient'); // off-team reads exactly like nonexistent
    const e = scheduleEncounter(input, actor.providerId, this.clock.now());
    await this.store.add(e);
    return e;
  }

  /** PUT semantics (the adapter has already checked If-Match against `e`). A signed note is locked: 409 unless nothing would change. */
  async replace(e: Encounter, input: ReplaceEncounterRequest): Promise<Encounter> {
    const updated = replaceEncounter(e, input, this.clock.now());
    if (updated === e) return e; // a no-op replacement is fine even on a signed note
    if (isLocked(e)) throw new ProblemError('encounter-signed', 'a signed note is a legal record and is not edited in place (addenda: Ch 16)');
    if (!(await this.store.replace(updated, e.version))) throw changedSinceRead();
    return updated;
  }

  /** Sign the note (the adapter has already checked If-Match: you sign the version you read). */
  async sign(actor: Actor, e: Encounter): Promise<Encounter> {
    const r = signEncounter(e, actor.providerId, this.clock.now());
    if (r === 'not-rendering-provider') throw new ProblemError('forbidden', 'only the rendering provider may sign this note');
    if (r === 'already-signed') throw new ProblemError('encounter-signed', `the encounter is already ${e.status}`);
    if (!(await this.store.replace(r, e.version))) throw changedSinceRead();
    return r;
  }

  // ── for other modules (exported by EncountersModule; Claims adapts them to its EncounterLedger port) ──
  find(id: EncounterId): Promise<Encounter | undefined> {
    return this.store.get(id);
  }
  /** signed → billed. A concurrent edit can't touch a signed note, so one re-read settles a lost CAS. */
  async markBilled(id: EncounterId): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const e = await this.store.get(id);
      if (!e) return;
      const billed = markBilled(e, this.clock.now());
      if (billed === e || (await this.store.replace(billed, e.version))) return;
    }
    throw new Error(`encounter ${id}: could not mark billed (concurrent writers)`);
  }
}
