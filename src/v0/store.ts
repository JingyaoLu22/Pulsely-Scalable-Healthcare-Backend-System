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
 * (Since Ch 9, vitals are parse-gated before they get here: see vitals.ts.)
 *
 * All data is SYNTHETIC. The accented names are deliberate: they exercise the
 * UTF-8 Content-Length invariant (Ch 2 §4).
 */
import type { VitalReading } from './vitals.js';

export interface Patient {
  id: string;
  mrn: string;
  name: string;
  birthDate: string;
}

/** A stored vital: a PARSED reading (Ch 9: no more `unknown` fields) plus server-owned fields. */
export type Vital = VitalReading & {
  id: string;
  patientId: string;
  /** Server-owned: taken from our clock, never from the client (Ch 1 authority invariant). */
  recordedAt: string;
};

export interface Store {
  getPatient(id: string): Patient | undefined;
  /** All patients, sorted by id (Ch 10: the keyset order for pagination). */
  listPatients(): Patient[];
  listVitals(patientId: string): Vital[];
  /** Takes only a parsed reading: the type is the gate's output. */
  addVital(patientId: string, reading: VitalReading): Vital;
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
    listPatients: () => [...patients.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    listVitals: (patientId) => [...(vitals.get(patientId) ?? [])],
    addVital(patientId, reading) {
      const vital: Vital = { ...reading, id: `v-${nextVital++}`, patientId, recordedAt: now().toISOString() };
      const list = vitals.get(patientId) ?? [];
      list.push(vital);
      vitals.set(patientId, list);
      return vital;
    },
  };
}
