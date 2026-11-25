/**
 * Pulsely v0 state: a plain in-memory store.
 *
 * DELIBERATELY NAIVE (the book's "early Pulsely is intentionally unsafe"):
 *  - State lives in process memory, so it dies on restart, and two instances
 *    behind a load balancer (Ch 6) will DISAGREE about a patient's vitals.
 *    That is the Ch 1 pitfall "per-user state in server memory" waiting to bite.
 *  - No audit trail of who read which chart.
 *  - No tenancy: every caller sees every patient.
 * Durable state arrives in Part IV (Ch 15+); audit in Ch 34; tenancy in Ch 32.
 *
 * All data is SYNTHETIC. The accented names are deliberate: they exercise the
 * UTF-8 Content-Length invariant (Ch 2 §4).
 */

export interface Patient {
  id: string;
  mrn: string;
  name: string;
  birthDate: string;
}

export interface Vital {
  id: string;
  patientId: string;
  /** v0 stores whatever the client sent here without checking its type. Ch 9 adds the parse gate. */
  type: unknown;
  value: unknown;
  unit: unknown;
  /** Server-owned: taken from our clock, never from the client (Ch 1 authority invariant). */
  recordedAt: string;
}

export interface Store {
  getPatient(id: string): Patient | undefined;
  listVitals(patientId: string): Vital[];
  addVital(patientId: string, input: { type: unknown; value: unknown; unit: unknown }): Vital;
}

const SYNTHETIC_PATIENTS: Patient[] = [
  { id: 'p-1001', mrn: 'MRN-000001', name: 'José Muñoz', birthDate: '1958-03-14' },
  { id: 'p-1002', mrn: 'MRN-000002', name: 'Zoë Okafor', birthDate: '1990-11-02' },
  { id: 'p-1003', mrn: 'MRN-000003', name: 'Wei Chen', birthDate: '1975-07-21' },
];

export function createStore(now: () => Date = () => new Date()): Store {
  const patients = new Map(SYNTHETIC_PATIENTS.map((p) => [p.id, { ...p }]));
  const vitals = new Map<string, Vital[]>();
  let nextVital = 1;

  return {
    getPatient: (id) => patients.get(id),
    listVitals: (patientId) => [...(vitals.get(patientId) ?? [])],
    addVital(patientId, input) {
      const vital: Vital = {
        id: `v-${nextVital++}`,
        patientId,
        type: input.type,
        value: input.value,
        unit: input.unit,
        recordedAt: now().toISOString(),
      };
      const list = vitals.get(patientId) ?? [];
      list.push(vital);
      vitals.set(patientId, list);
      return vital;
    },
  };
}
