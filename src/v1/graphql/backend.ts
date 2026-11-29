/**
 * The GraphQL resolvers' view of the backend, INSTRUMENTED (Ch 12 Ex 1: "turn on
 * query logging and count the DB hits").
 *
 * Pulsely's stores are in memory until Part IV, so every repository call is
 * logged as the SQL it stands for, and every orders-service call as the RPC it
 * is. A per-request BackendLog counts them: the N+1 is read off that count
 * (and returned in the response's `extensions.backend`).
 */
import type { Store, Patient } from '../../v0/store.js';
import type { ClinicalStore } from '../clinical-store.js';
import type { Encounter } from '../domain/encounters.js';
import type { OrdersClient, WireOrder } from '../orders-client.js';

export class BackendLog {
  db = 0;
  rpc = 0;
  readonly lines: string[] = [];
  query(sql: string): void {
    this.db++;
    if (this.lines.length < 200) this.lines.push(`[db] ${sql}`);
  }
  call(method: string, detail: string): void {
    this.rpc++;
    if (this.lines.length < 200) this.lines.push(`[rpc] OrderService/${method} ${detail}`);
  }
}

const UPCOMING: ReadonlySet<Encounter['status']> = new Set(['scheduled', 'arrived', 'in-progress']);

export function patientRepo(store: Store, log: BackendLog) {
  return {
    findById(id: string): Patient | undefined {
      log.query(`SELECT * FROM patients WHERE id = '${id}'`);
      return store.getPatient(id);
    },
    /** ONE query for many ids: what a DataLoader batch function calls. */
    findByIds(ids: readonly string[]): Array<Patient | undefined> {
      log.query(`SELECT * FROM patients WHERE id = ANY($1)  -- ${ids.length} ids`);
      return ids.map((id) => store.getPatient(id));
    },
  };
}

export function encounterRepo(clinical: ClinicalStore, log: BackendLog) {
  const byTime = (a: Encounter, b: Encounter) => a.scheduledFor.getTime() - b.scheduledFor.getTime() || (a.id < b.id ? -1 : 1);
  return {
    worklist(careTeam: ReadonlySet<string>, first: number): Encounter[] {
      log.query(`SELECT * FROM encounters WHERE patient_id = ANY($careTeam) AND status IN (…) ORDER BY scheduled_for, id LIMIT ${first}`);
      return clinical.listEncounters().filter((e) => careTeam.has(e.patientId) && UPCOMING.has(e.status)).sort(byTime).slice(0, first);
    },
    /** Upcoming encounters for MANY patients in one query (the Patient.encounters loader). */
    upcomingForPatients(patientIds: readonly string[], first: number): Map<string, Encounter[]> {
      log.query(`SELECT * FROM encounters WHERE patient_id = ANY($1) …  -- ${patientIds.length} patients`);
      const want = new Set(patientIds);
      const out = new Map<string, Encounter[]>(patientIds.map((id) => [id, []]));
      for (const e of clinical.listEncounters().filter((x) => want.has(x.patientId) && UPCOMING.has(x.status)).sort(byTime)) {
        const list = out.get(e.patientId);
        if (list && list.length < first) list.push(e);
      }
      return out;
    },
  };
}

export function ordersGateway(client: OrdersClient, log: BackendLog) {
  return {
    getOrder(id: string): Promise<WireOrder | null> {
      log.call('GetOrder', id);
      return client.getOrder(id);
    },
    batchGetOrders(ids: readonly string[]): Promise<Map<string, WireOrder>> {
      log.call('BatchGetOrders', `${ids.length} ids`);
      return client.batchGetOrders(ids);
    },
  };
}
