/**
 * Clinical orders (Ch 11): labs, prescriptions, referrals. Read-only in this
 * chapter: the book's Ex 1 paginates `/orders`, and its §1 "buggy partner sync
 * loop" polls it. Order ENTRY (an unsafe write that will need an Idempotency-Key,
 * ADR-010 c) and async fulfilment arrive with Ch 12 (gRPC GetOrder) and Part V.
 *
 * Seeded deterministically. Synthetic patients, real public code systems
 * (LOINC for labs, RxNorm for drugs; reference data, not patient data).
 * Orders placed as one ORDER SET share the same millisecond on purpose: the
 * keyset tiebreaker (createdAt, id) must handle ties on real-looking data.
 */
import { randomUUIDv7 } from 'node:crypto';
import { z } from 'zod';
import { PatientIdSchema, ProviderIdSchema, type PatientId, type ProviderId } from './ids.js';

export const OrderIdSchema = z.uuid().brand<'OrderId'>();
export type OrderId = z.infer<typeof OrderIdSchema>;

export const ORDER_KINDS = ['lab', 'prescription', 'referral'] as const;
export type OrderKind = (typeof ORDER_KINDS)[number];
export const ORDER_STATUSES = ['ordered', 'in-progress', 'completed', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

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
        orders.push({
          id: OrderIdSchema.parse(randomUUIDv7()),
          patientId: PatientIdSchema.parse(patient),
          kind: item.kind,
          codeSystem: item.codeSystem,
          code: item.code,
          display: item.display,
          status: ORDER_STATUSES[(n + i) % 3] ?? 'ordered', // cancelled stays rare: only set by hand in tests
          orderedBy: ProviderIdSchema.parse(provider),
          performer: item.performers[(n + i) % item.performers.length] ?? 'org-acme-labs',
          createdAt: new Date(at),
        });
      }
      n++;
      at += 15 * 3_600_000 + (n % 7) * 60_000;
    }
  }
  return orders;
}
