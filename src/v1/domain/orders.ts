/**
 * Clinical orders (Ch 11): labs, prescriptions, referrals. Read-only so far:
 * the book's Ch 11 Ex 1 paginates `/orders`, and its §1 "buggy partner sync loop"
 * polls it. Order ENTRY (an unsafe write that will need an Idempotency-Key,
 * ADR-010 c) and async fulfilment arrive in Part V.
 *
 * Ch 12: the ORDERS SERVICE (src/orders/, gRPC) owns these, with their lab
 * RESULTS. v1 keeps a read model of the catalog for its REST `/v1/orders` and
 * asks the orders service, over gRPC, for the results its worklist shows. Both
 * processes seed from this one module (a shared kernel until Ch 39 draws real
 * context boundaries), so ids are DETERMINISTIC: the two must agree.
 *
 * Synthetic patients, real public code systems (LOINC for labs, RxNorm for
 * drugs; reference data, not patient data). Orders placed as one ORDER SET share
 * the same millisecond on purpose: the keyset tiebreaker (createdAt, id) must
 * handle ties on real-looking data.
 */
import { z } from 'zod';
import { PatientIdSchema, ProviderIdSchema, type PatientId, type ProviderId } from './ids.js';

export const OrderIdSchema = z.uuid().brand<'OrderId'>();
export type OrderId = z.infer<typeof OrderIdSchema>;

export const ORDER_KINDS = ['lab', 'prescription', 'referral'] as const;
export type OrderKind = (typeof ORDER_KINDS)[number];
export const ORDER_STATUSES = ['ordered', 'in-progress', 'completed', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** A resulted lab (Ch 12). Only completed lab orders have one. */
export interface LabResult {
  readonly valueNum: number;
  readonly unit: string;
  /** Upper limit of the reference range: above it the result is flagged high. */
  readonly referenceHigh: number;
  readonly resultedAt: Date;
}

export interface Order {
  readonly id: OrderId;
  readonly patientId: PatientId;
  readonly kind: OrderKind;
  readonly codeSystem: 'LOINC' | 'RxNorm' | 'pulsely-specialty';
  readonly code: string;
  readonly display: string;
  readonly status: OrderStatus;
  readonly orderedBy: ProviderId;
  /** The organisation that fulfils it: a reference lab, a pharmacy, a specialist practice. */
  readonly performer: string;
  readonly createdAt: Date;
  /** Completed labs only. Not part of the REST order DTO (explicit mapping); the worklist gets it over gRPC. */
  readonly result: LabResult | null;
}

/**
 * A deterministic, valid UUIDv7 (RFC 9562): the 48-bit millisecond timestamp,
 * version 7, variant 10xx, then a sequence number where the random bits would be.
 * Same seed → same ids in every process; still time-ordered, still unique.
 */
export function seededUuidV7(ms: number, seq: number): string {
  const t = ms.toString(16).padStart(12, '0');
  const r = seq.toString(16).padStart(18, '0');
  return `${t.slice(0, 8)}-${t.slice(8, 12)}-7${r.slice(0, 3)}-8${r.slice(3, 6)}-${r.slice(6, 18)}`;
}

/** Synthetic result ranges per LOINC code: [low, high] of the generated value, the reference upper limit, the unit. */
const RESULT_SHAPES: Readonly<Record<string, { lo: number; hi: number; refHigh: number; unit: string; dp: number }>> = {
  '4548-4': { lo: 5.0, hi: 9.4, refHigh: 5.6, unit: '%', dp: 1 }, // HbA1c
  '2345-7': { lo: 78, hi: 190, refHigh: 99, unit: 'mg/dL', dp: 0 }, // glucose
  '2160-0': { lo: 0.6, hi: 1.9, refHigh: 1.3, unit: 'mg/dL', dp: 2 }, // creatinine
  '718-7': { lo: 10.8, hi: 16.4, refHigh: 17.5, unit: 'g/dL', dp: 1 }, // hemoglobin
};

function resultFor(code: string, n: number, orderedAt: number): LabResult | null {
  const shape = RESULT_SHAPES[code];
  if (!shape) return null;
  const frac = ((n * 7919) % 1000) / 1000; // deterministic spread over the range
  const factor = 10 ** shape.dp;
  return {
    valueNum: Math.round((shape.lo + frac * (shape.hi - shape.lo)) * factor) / factor,
    unit: shape.unit,
    referenceHigh: shape.refHigh,
    resultedAt: new Date(orderedAt + 26 * 3_600_000), // resulted about a day later
  };
}

const CATALOG: ReadonlyArray<{ kind: OrderKind; codeSystem: Order['codeSystem']; code: string; display: string; performers: readonly string[] }> = [
  { kind: 'lab', codeSystem: 'LOINC', code: '4548-4', display: 'Hemoglobin A1c/Hemoglobin.total in Blood', performers: ['org-acme-labs', 'org-northside-lab'] },
  { kind: 'lab', codeSystem: 'LOINC', code: '2345-7', display: 'Glucose [Mass/volume] in Serum or Plasma', performers: ['org-acme-labs'] },
  { kind: 'lab', codeSystem: 'LOINC', code: '2160-0', display: 'Creatinine [Mass/volume] in Serum or Plasma', performers: ['org-acme-labs', 'org-northside-lab'] },
  { kind: 'lab', codeSystem: 'LOINC', code: '718-7', display: 'Hemoglobin [Mass/volume] in Blood', performers: ['org-northside-lab'] },
  { kind: 'prescription', codeSystem: 'RxNorm', code: '314076', display: 'lisinopril 10 MG Oral Tablet', performers: ['org-main-st-pharmacy'] },
  { kind: 'prescription', codeSystem: 'RxNorm', code: '197361', display: 'amlodipine 5 MG Oral Tablet', performers: ['org-main-st-pharmacy'] },
  { kind: 'referral', codeSystem: 'pulsely-specialty', code: 'cardiology', display: 'Referral to cardiology', performers: ['org-heart-associates'] },
];

/** At least 40 orders per synthetic patient (an order set can overshoot by 2); every 5th visit places a 3-order set in the same millisecond. */
export function seedOrders(): Order[] {
  const owners: ReadonlyArray<[string, string]> = [
    ['p-1001', 'c-reyes'],
    ['p-1002', 'c-okafor'],
    ['p-1003', 'c-reyes'],
  ];
  const orders: Order[] = [];
  const base = Date.parse('2026-10-01T13:00:00.000Z');
  let n = 0;
  for (const [patient, provider] of owners) {
    let at = base + orders.length * 61_000; // patients interleave in time
    while (orders.filter((o) => o.patientId === patient).length < 40) {
      const setSize = n % 5 === 0 ? 3 : 1; // an order set: same instant, several orders
      for (let i = 0; i < setSize; i++) {
        const item = CATALOG[(n + i) % CATALOG.length];
        if (!item) continue;
        const status = ORDER_STATUSES[(n + i) % 3] ?? 'ordered'; // cancelled stays rare: only set by hand in tests
        orders.push({
          id: OrderIdSchema.parse(seededUuidV7(at, orders.length)),
          patientId: PatientIdSchema.parse(patient),
          kind: item.kind,
          codeSystem: item.codeSystem,
          code: item.code,
          display: item.display,
          status,
          orderedBy: ProviderIdSchema.parse(provider),
          performer: item.performers[(n + i) % item.performers.length] ?? 'org-acme-labs',
          createdAt: new Date(at),
          result: item.kind === 'lab' && status === 'completed' ? resultFor(item.code, n + i, at) : null,
        });
      }
      n++;
      at += 15 * 3_600_000 + (n % 7) * 60_000;
    }
  }
  return orders;
}
