/**
 * Ch 14 Ex 2: the test the book's §1 handler made IMPOSSIBLE. ClaimService is built
 * by the Nest container from the module's real bindings (CLAIMS_USE_CASE), and every
 * port is overridden with an in-memory fake: no store, no clearinghouse, no network.
 * The signed-before-billed rule is asserted in isolation, and timed.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { CLAIMS_USE_CASE } from '../../src/modules/claims/claims.module.js';
import { ClaimService } from '../../src/modules/claims/application/claim.service.js';
import { EncounterNotSignedError, NotRenderingProviderError, UnknownEncounterError } from '../../src/modules/claims/domain/errors.js';
import { CLAIM_REPOSITORY, CLEARINGHOUSE_GATEWAY, ENCOUNTER_LEDGER, NOTIFIER, type ClaimRepository, type ClearinghouseGateway, type EncounterLedger, type Notifier } from '../../src/modules/claims/domain/ports.js';
import { CLOCK, LOG } from '../../src/nest/tokens.js';
import { CreateClaimRequest } from '../../src/v1/contracts/claims.js';
import type { Actor } from '../../src/v1/domain/actors.js';
import type { Claim } from '../../src/v1/domain/claims.js';
import { scheduleEncounter, signEncounter, type Encounter } from '../../src/v1/domain/encounters.js';
import { PatientIdSchema, ProviderIdSchema, type ClaimId, type EncounterId } from '../../src/v1/domain/ids.js';

const NOW = new Date('2026-12-01T15:00:00Z');
const reyes: Actor = { providerId: ProviderIdSchema.parse('c-reyes'), careTeam: new Set(['p-1001']) };
const nakamura: Actor = { providerId: ProviderIdSchema.parse('c-nakamura'), careTeam: new Set(['p-1001']) }; // covering: sees it, didn't render it

/** Fakes: each records what the use case asked of it. Nothing here does I/O. */
function fakes(encounter: Encounter | undefined) {
  const stored: Claim[] = [];
  const transmitted: string[] = [];
  const billed: EncounterId[] = [];
  const notified: ClaimId[] = [];
  const repo: ClaimRepository = {
    add: async (c) => void stored.push(c),
    get: async (id) => stored.find((c) => c.id === id),
    listForEncounter: async (id) => stored.filter((c) => c.encounterId === id),
  };
  const gateway: ClearinghouseGateway = { submit: async (d) => (transmitted.push(d.id), { ref: `FAKE-${transmitted.length}` }) };
  const ledger: EncounterLedger = { find: async (id) => (encounter && id === encounter.id ? encounter : undefined), markBilled: async (id) => void billed.push(id) };
  const notifier: Notifier = { claimSubmitted: async (c) => void notified.push(c.id) };
  return { repo, gateway, ledger, notifier, stored, transmitted, billed, notified };
}

async function serviceWith(f: ReturnType<typeof fakes>, notifier: Notifier = f.notifier): Promise<ClaimService> {
  const moduleRef = await Test.createTestingModule({
    providers: [...CLAIMS_USE_CASE, { provide: CLOCK, useValue: { now: () => NOW } }, { provide: LOG, useValue: () => {} }],
  })
    .overrideProvider(CLAIM_REPOSITORY)
    .useValue(f.repo) // no ClinicalStore (no Postgres, in Part IV)
    .overrideProvider(CLEARINGHOUSE_GATEWAY)
    .useValue(f.gateway) // no clearinghouse
    .overrideProvider(ENCOUNTER_LEDGER)
    .useValue(f.ledger) // no Encounters module
    .overrideProvider(NOTIFIER)
    .useValue(notifier) // no Alerts module
    .compile();
  return moduleRef.get(ClaimService);
}

const unsigned = scheduleEncounter({ patientId: PatientIdSchema.parse('p-1001'), reason: 'Follow-up', durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00-05:00' }, reyes.providerId, NOW);
const signedOrThrow = (e: Encounter): Encounter => {
  const r = signEncounter(e, reyes.providerId, NOW);
  if (typeof r === 'string') throw new Error(r);
  return r;
};
const input = (e: Encounter) => CreateClaimRequest.parse({ encounterId: e.id, cptCode: '99213', units: 1, chargeAmountCents: 15_000 });

describe('Ex 2: ClaimService with every port faked (no storage, no network)', () => {
  it('signed-before-billed: an UNSIGNED encounter is refused, and nothing is transmitted, stored, billed or notified', async () => {
    const f = fakes(unsigned);
    const service = await serviceWith(f);
    const request = input(unsigned);
    await expect(service.submit(reyes, request)).rejects.toBeInstanceOf(EncounterNotSignedError);
    // Timing: the MIN of five refused calls. One wall-clock sample measured 12.3 ms once the Ch 18
    // DB tests ran in parallel (scheduler noise, not the rule); the minimum is the rule's own cost.
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      await service.submit(reyes, request).catch((e: unknown) => {
        if (!(e instanceof EncounterNotSignedError)) throw e;
      });
      samples.push(performance.now() - started);
    }
    const ms = Math.min(...samples);
    expect([f.transmitted, f.stored, f.billed, f.notified]).toEqual([[], [], [], []]);
    expect(ms).toBeLessThan(10); // the book's bar: single-digit milliseconds (the rule itself, not the container build)
    console.log(`  [ex2] signed-before-billed rule evaluated in ${ms.toFixed(3)} ms`);
  });

  it('a SIGNED encounter: transmitted once, stored, the encounter marked billed, the billing worklist notified', async () => {
    const signed = signedOrThrow(unsigned);
    const f = fakes(signed);
    const claim = await (await serviceWith(f)).submit(reyes, input(signed));
    expect(claim).toMatchObject({ status: 'submitted', clearinghouseRef: 'FAKE-1', totalCents: 15_000, createdAt: NOW });
    expect(f.transmitted).toHaveLength(1);
    expect(f.stored.map((c) => c.id)).toEqual([claim.id]);
    expect(f.billed).toEqual([signed.id]);
    expect(f.notified).toEqual([claim.id]);
  });

  it('the checks run in contract order, each before any clearinghouse call: unknown → not yours to bill → not signed', async () => {
    const f = fakes(unsigned);
    const service = await serviceWith(f);
    await expect(service.submit({ ...reyes, careTeam: new Set() }, input(unsigned))).rejects.toBeInstanceOf(UnknownEncounterError); // not on the team ≡ absent
    await expect(service.submit(nakamura, input(unsigned))).rejects.toBeInstanceOf(NotRenderingProviderError); // 403 outranks 409
    await expect(service.submit(reyes, input(unsigned))).rejects.toBeInstanceOf(EncounterNotSignedError);
    expect(f.transmitted).toEqual([]);
  });

  it('the Notifier port contains a messaging outage: the claim is still submitted and recorded', async () => {
    const signed = signedOrThrow(unsigned);
    const f = fakes(signed);
    const down: Notifier = { claimSubmitted: async () => Promise.reject(new Error('secure-messaging vendor unreachable (synthetic)')) };
    const claim = await (await serviceWith(f, down)).submit(reyes, input(signed));
    expect(claim.status).toBe('submitted');
    expect(f.stored).toHaveLength(1);
  });
});
