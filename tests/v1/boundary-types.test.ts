/**
 * Ch 9 Ex 1: prove the gate works TWO ways.
 *  1. At COMPILE time: downstream code accepts only the gate's output. Each
 *     `@ts-expect-error` below MUST be an error; if a refactor ever makes the
 *     raw value acceptable, the directive becomes unused and `npm run typecheck`
 *     FAILS. (vitest does not type-check; the typecheck script does.)
 *  2. At RUN time: the hostile inputs fail AT THE GATE with a useful issue.
 */
import { describe, expect, expectTypeOf, it } from 'vitest';
import { CreateClaimRequest, toClaimResponse, type ValidatedClaim } from '../../src/v1/contracts/claims.js';
import { createEncounterRequest, NAIVE_REASON, SAFE_REASON, toEncounterResponse } from '../../src/v1/contracts/encounters.js';
import { draftClaim, markSubmitted, totalCents } from '../../src/v1/domain/claims.js';
import { scheduleEncounter } from '../../src/v1/domain/encounters.js';
import { EncounterIdSchema, PatientIdSchema, ProviderIdSchema, type EncounterId } from '../../src/v1/domain/ids.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';

const ENC = '3f1c2a8e-9b7d-4c1e-8f2a-1b2c3d4e5f60';
const goodClaim = { encounterId: ENC, cptCode: '99213', units: 2, chargeAmountCents: 15_000 };

describe('compile-time: only the gate can produce a ValidatedClaim', () => {
  it('downstream functions reject raw input and look-alike objects', () => {
    const raw: unknown = JSON.parse(JSON.stringify(goodClaim));
    // @ts-expect-error: `unknown` straight off the wire is not a ValidatedClaim
    expect(() => totalCents(raw)).not.toThrow(); // (it "works" at runtime: that is exactly the danger)
    const lookalike = { encounterId: EncounterIdSchema.parse(ENC), cptCode: '99213', units: 2, chargeAmountCents: 15_000 };
    // @ts-expect-error: right shape, right field types, but no brand: structural typing is NOT enough
    totalCents(lookalike);
    // @ts-expect-error: the §1 incident's `as` cast still cannot fake the brand
    totalCents(raw as { encounterId: EncounterId; cptCode: string; units: number; chargeAmountCents: number });

    const parsed = CreateClaimRequest.parse(raw);
    expectTypeOf(parsed).toEqualTypeOf<ValidatedClaim>();
    expect(totalCents(parsed)).toBe(30_000); // compiles: this is the gate's output
  });

  it('branded ids do not mix even though all are strings at runtime', () => {
    const store = createClinicalStore();
    const patientId = PatientIdSchema.parse('p-1001');
    // @ts-expect-error: a PatientId is not an EncounterId
    store.getEncounter(patientId);
    // @ts-expect-error: neither is a bare string
    store.getEncounter(ENC);
    expect(store.getEncounter(EncounterIdSchema.parse(ENC))).toBeUndefined();
  });
});

describe('run-time: hostile inputs fail at the gate', () => {
  const issues = (input: unknown) => {
    const r = CreateClaimRequest.safeParse(input);
    return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.') || '(body)'}:${i.code}`);
  };

  it('the book’s §1 incident, reproduced without a gate (and corrected: `*` coerces, `+` concatenates)', () => {
    type CreateClaim = { chargeAmount: number; units: number };
    const body = JSON.parse('{"chargeAmount":"150.00","units":2}') as CreateClaim; // the lie: compiles, checks nothing
    // ERRATUM: the book says "150.00" * 2 → NaN. `*` coerces numeric strings, so it is 300.
    expect(body.chargeAmount * body.units).toBe(300);
    // The same lie still corrupts money, silently, in the two ways that DO happen:
    let total = 0;
    total += body.chargeAmount; // `+` with a string CONCATENATES
    expect(total).toBe('0150.00');
    const eu = JSON.parse('{"chargeAmount":"150,00","units":2}') as CreateClaim; // a locale-formatted client
    expect(eu.chargeAmount * eu.units).toBeNaN();
    expect(eu.chargeAmount * eu.units > 0).toBe(false); // why a reconciliation job with `total > 0` silently skips it
  });

  it('rejects the stringy charge (money is never coerced)', () => {
    expect(issues({ ...goodClaim, chargeAmountCents: '150.00' })).toEqual(['chargeAmountCents:invalid_type']);
  });

  it('rejects over-posting: role, server-owned fields, __proto__', () => {
    expect(issues({ ...goodClaim, role: 'admin' })).toEqual(['(body):unrecognized_keys']);
    expect(issues({ ...goodClaim, totalCents: 1 })).toEqual(['(body):unrecognized_keys']);
    expect(issues(JSON.parse(`{"encounterId":"${ENC}","cptCode":"99213","units":2,"chargeAmountCents":15000,"__proto__":{"isAdmin":true}}`))).toEqual([
      '(body):unrecognized_keys',
    ]);
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined(); // and nothing leaked onto Object.prototype
  });

  it('units: integers or digit strings only (no Number() surprises)', () => {
    expect(CreateClaimRequest.parse({ ...goodClaim, units: '2' }).units).toBe(2);
    for (const units of [true, '0x10', '1e2', ' 2 ', '2.5', [3], 0, 1000]) expect(issues({ ...goodClaim, units }), JSON.stringify(units)).not.toEqual([]);
  });

  it('type confusion: arrays and objects where scalars belong', () => {
    expect(issues({ ...goodClaim, cptCode: ['99213'] })).toEqual(['cptCode:invalid_type']);
    expect(issues([goodClaim])).toEqual(['(body):invalid_type']);
    expect(issues({ ...goodClaim, encounterId: 'p-1001' })).toEqual(['encounterId:invalid_format']);
  });
});

describe('DTOs are not entities', () => {
  it('response DTOs expose exactly their declared fields (no createdBy, version, patientId)', () => {
    const provider = ProviderIdSchema.parse('c-reyes');
    const input = createEncounterRequest().parse({ patientId: 'p-1001', reason: 'Follow-up: BP check', durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00Z' });
    const encounter = scheduleEncounter(input, provider, new Date('2026-11-25T10:00:00Z'));
    // Ch 10 added `note` and `updatedAt` to the representation, deliberately and additively (the
    // ETag carries the version, so `version` still stays inside)
    expect(Object.keys(toEncounterResponse(encounter)).sort()).toEqual([
      'createdAt',
      'durationMinutes',
      'id',
      'note',
      'noteContent', // Ch 11: the expand phase of note → noteContent (both emitted)
      'patientId',
      'reason',
      'scheduledFor',
      'signedAt', // Ch 14: additive (when the note was signed; null until then)
      'status',
      'updatedAt',
    ]);
    const claim = markSubmitted(draftClaim(CreateClaimRequest.parse({ ...goodClaim, encounterId: encounter.id }), encounter, provider, new Date()), 'CH-000001');
    expect(claim.createdBy).toBe('c-reyes'); // the entity has it…
    expect(Object.keys(toClaimResponse(claim)).sort()).toEqual([
      'chargeAmountCents',
      'clearinghouseRef',
      'cptCode',
      'createdAt',
      'encounterId',
      'id',
      'paidAmountCents', // Ch 12 (additive): set by the clearinghouse webhook
      'status',
      'totalCents',
      'units',
    ]); // …the DTO does not
  });
});

describe('the reason regexes (Ch 9 Ex 4)', () => {
  it('SAFE_REASON accepts exactly the language NAIVE_REASON accepts (exhaustive over short strings)', () => {
    const alphabet = ['a', 'b', ' ', '\t', '!', '-'];
    let checked = 0;
    const walk = (s: string) => {
      if (s.length > 0) {
        expect(SAFE_REASON.test(s), JSON.stringify(s)).toBe(NAIVE_REASON.test(s));
        checked++;
      }
      if (s.length < 7) for (const c of alphabet) walk(s + c);
    };
    walk('');
    expect(checked).toBe(335_922); // 6 + 6² + … + 6⁷
  });

  it('SAFE_REASON stays linear on the ReDoS payload', () => {
    const attack = 'a'.repeat(400) + '!';
    const t = performance.now();
    expect(SAFE_REASON.test(attack)).toBe(false);
    expect(performance.now() - t).toBeLessThan(20);
  });
});
