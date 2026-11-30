/**
 * The encounter store port (Ch 19: encounters move to Postgres, ADR-016/017's schedule).
 *
 * What changed from the in-memory ClinicalStore it replaces:
 * - async (one adapter is a database);
 * - PAGING is pushed into the store: `page()` takes the keyset position and a limit, so the
 *   Postgres adapter answers with `WHERE (k, id) > (…) ORDER BY k, id LIMIT n+1` over an
 *   index, instead of every row being fetched and sorted in JavaScript (Ch 11's note that
 *   "the flat-cost index seek is what Postgres adds in Part IV");
 * - `replace()` is a COMPARE-AND-SWAP on the version: across processes there is no
 *   run-to-completion to lean on (Ch 17), so the write itself carries the precondition.
 */
import type { ClinicalStore } from '../../v1/clinical-store.js';
import type { KeyTuple } from '../../v1/cursor.js';
import type { Encounter } from '../../v1/domain/encounters.js';
import type { EncounterId } from '../../v1/domain/ids.js';
import { keysetPage, type SortSpec } from '../../v1/pagination.js';
import { byCreated } from '../shared/paging.js';

/** The sort allow-list (ADR-011 a): each is a total order ending in the unique id; the Postgres adapter mirrors it in SQL. */
export const ENCOUNTER_ORDERS = {
  oldest: byCreated<Encounter>('asc'), // the Ch 10 default ("oldest first"): changing a default IS a breaking change
  new: byCreated<Encounter>('desc'),
  scheduled: { dir: 'asc', key: (e) => [e.scheduledFor.getTime(), e.id] },
} as const satisfies Record<string, SortSpec<Encounter>>;
export type EncounterOrder = keyof typeof ENCOUNTER_ORDERS;

/** Open clinical work: what the GraphQL worklist shows (Ch 12). */
export const OPEN_STATUSES: ReadonlySet<Encounter['status']> = new Set(['scheduled', 'arrived', 'in-progress']);

export interface EncounterPageQuery {
  /** the patients whose encounters may be returned (the care team, or one patient of it) */
  patients: readonly string[];
  /** Ch 19: full-text over the note (Postgres: English stemming, every word; in memory: every word as a case-insensitive substring) */
  text?: string | undefined;
  order: EncounterOrder;
  /** the keyset position: rows strictly after this key, in `order` */
  after?: KeyTuple | undefined;
  limit: number;
}

export interface EncounterStore {
  page(q: EncounterPageQuery): Promise<{ items: Encounter[]; hasMore: boolean }>;
  get(id: EncounterId): Promise<Encounter | undefined>;
  add(e: Encounter): Promise<void>;
  /** Write `next` only if the stored version is still `expectedVersion`. false = someone else wrote first. */
  replace(next: Encounter, expectedVersion: number): Promise<boolean>;
  /** Open encounters of these patients, by (scheduledFor, id), at most `first` (the worklist). */
  upcoming(patients: readonly string[], first: number): Promise<Encounter[]>;
  /** The same, at most `firstEach` PER patient, in one round trip (the Patient.encounters loader). */
  upcomingByPatient(patients: readonly string[], firstEach: number): Promise<Map<string, Encounter[]>>;
}

const byScheduled = (a: Encounter, b: Encounter) => a.scheduledFor.getTime() - b.scheduledFor.getTime() || (a.id < b.id ? -1 : 1);

/** The in-memory adapter over Ch 10's ClinicalStore (the default; tests read `clinical` directly). */
export class InMemoryEncounterStore implements EncounterStore {
  constructor(private readonly clinical: ClinicalStore) {}

  async page(q: EncounterPageQuery): Promise<{ items: Encounter[]; hasMore: boolean }> {
    const want = new Set(q.patients);
    const words = q.text?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const matches = (note: string) => words.every((w) => note.toLowerCase().includes(w));
    const p = keysetPage(
      this.clinical.listEncounters().filter((e) => want.has(e.patientId) && matches(e.note)),
      ENCOUNTER_ORDERS[q.order],
      q.limit,
      q.after,
    );
    return { items: p.items, hasMore: p.hasMore };
  }
  async get(id: EncounterId): Promise<Encounter | undefined> {
    return this.clinical.getEncounter(id);
  }
  async add(e: Encounter): Promise<void> {
    this.clinical.addEncounter(e);
  }
  async replace(next: Encounter, expectedVersion: number): Promise<boolean> {
    // no await between the check and the write: atomic within this process
    if (this.clinical.getEncounter(next.id)?.version !== expectedVersion) return false;
    this.clinical.saveEncounter(next);
    return true;
  }
  async upcoming(patients: readonly string[], first: number): Promise<Encounter[]> {
    const want = new Set(patients);
    return this.clinical
      .listEncounters()
      .filter((e) => want.has(e.patientId) && OPEN_STATUSES.has(e.status))
      .sort(byScheduled)
      .slice(0, first);
  }
  async upcomingByPatient(patients: readonly string[], firstEach: number): Promise<Map<string, Encounter[]>> {
    const out = new Map<string, Encounter[]>(patients.map((id) => [id, []]));
    for (const e of await this.upcoming(patients, Number.MAX_SAFE_INTEGER)) {
      const list = out.get(e.patientId);
      if (list && list.length < firstEach) list.push(e);
    }
    return out;
  }
}
