/**
 * The GraphQL resolvers' view of the backend, INSTRUMENTED (Ch 12 Ex 1: "turn on
 * query logging and count the DB hits").
 *
 * Every repository call is logged as the SQL it stands for (since Ch 19 it may BE that
 * SQL: the ports have Postgres adapters), and every orders-service call as the RPC it
 * is. A per-request BackendLog counts them: the N+1 is read off that count
 * (and returned in the response's `extensions.backend`).
 */
import type { EncounterStore } from '../../modules/encounters/encounter-store.js';
import type { PatientDirectory } from '../../modules/patients/patient-directory.js';
import type { Patient } from '../../v0/store.js';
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

export function patientRepo(directory: PatientDirectory, log: BackendLog) {
  return {
    findById(id: string): Promise<Patient | undefined> {
      log.query(`SELECT … FROM patients WHERE api_id = '${id}'`);
      return directory.get(id);
    },
    /** ONE query for many ids: what a DataLoader batch function calls. */
    async findByIds(ids: readonly string[]): Promise<Array<Patient | undefined>> {
      log.query(`SELECT … FROM patients WHERE api_id = ANY($1)  -- ${ids.length} ids`);
      const found = new Map((await directory.many(ids)).map((p) => [p.id, p]));
      return ids.map((id) => found.get(id));
    },
  };
}

export function encounterRepo(store: EncounterStore, log: BackendLog) {
  return {
    worklist(careTeam: ReadonlySet<string>, first: number): Promise<Encounter[]> {
      log.query(`SELECT … FROM encounters WHERE patient IN ($careTeam) AND status IN (…) ORDER BY scheduled_for, id LIMIT ${first}`);
      return store.upcoming([...careTeam], first);
    },
    /** Upcoming encounters for MANY patients in one query (the Patient.encounters loader). */
    upcomingForPatients(patientIds: readonly string[], first: number): Promise<Map<string, Encounter[]>> {
      log.query(`SELECT … FROM unnest($1) CROSS JOIN LATERAL (… LIMIT ${first})  -- ${patientIds.length} patients`);
      return store.upcomingByPatient(patientIds, first);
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
