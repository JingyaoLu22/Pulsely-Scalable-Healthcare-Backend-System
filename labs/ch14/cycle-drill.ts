/**
 * Ch 14 Ex 5a: a circular dependency, diagnosed and fixed the RIGHT way.
 *
 *   npx tsx labs/ch14/cycle-drill.ts
 *
 * The domain pull: Claims must ask Encounters "is it signed?", and the first claim
 * must move the encounter to `billed`. Written naively, Encounters calls Claims back
 * and the two services need each other.
 *
 *   A1. cycle, SYMBOL tokens      Nest 12.5.0 crashes while FORMATTING its own error
 *                                 (injector.js:89 interpolates the token: "Cannot convert a
 *                                 Symbol value to a string"): the diagnosis is lost
 *   A2. cycle, string tokens      Nest's real message: "A circular dependency has been detected"
 *   B. cycle, class tokens        refused before Nest runs: TypeScript (TS2449, used before its
 *                                 declaration) and JavaScript (TDZ ReferenceError)
 *   C. the bandage: forwardRef    boots; but a constructor that USES its dependency meets a
 *                                 half-built object (its own dependencies not injected yet)
 *   D. the fix: invert via a PORT Claims owns `EncounterLedger`; Encounters knows nothing of
 *                                 Claims (exactly src/modules/claims: ports.ts + adapters.ts)
 */
import 'reflect-metadata';
import { forwardRef, Inject, Injectable, Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '';

async function attempt(root: () => DynamicModule | (new () => unknown)): Promise<{ outcome: string; detail: string }> {
  try {
    const app = await NestFactory.createApplicationContext(root(), { logger: false, abortOnError: false });
    await app.close();
    return { outcome: 'boots', detail: '' };
  } catch (err) {
    return { outcome: err instanceof ReferenceError ? 'ReferenceError (before Nest runs)' : 'Nest refuses to build the graph', detail: firstLine(err) };
  }
}

// ── A. a cycle between two providers, by symbol (A1) and by string (A2) token ──
const RECORDS = Symbol('EncounterRecords');
const BILLING = Symbol('ClaimBilling');
class RecordsA {
  constructor(readonly billing: unknown) {}
}
class BillingA {
  constructor(readonly records: unknown) {}
}
const cycleA = (records: symbol | string, billing: symbol | string) => (): DynamicModule => ({
  module: class CycleA {},
  providers: [
    { provide: records, useFactory: (b: unknown) => new RecordsA(b), inject: [billing] },
    { provide: billing, useFactory: (r: unknown) => new BillingA(r), inject: [records] },
  ],
});

// ── B. the same cycle by CLASS token: declared inside a function so the TDZ fires at call time ──
const cycleB = (): DynamicModule => {
  @Injectable()
  class Records {
    // @ts-expect-error TS2449: the type checker refuses this cycle before anything runs
    constructor(@Inject(Billing) readonly billing: unknown) {} // and at runtime Billing is in its temporal dead zone
  }
  @Injectable()
  class Billing {
    constructor(@Inject(Records) readonly records: unknown) {}
  }
  return { module: class CycleB {}, providers: [Records, Billing] };
};

// ── C. the bandage: forwardRef on both sides ───────────────────────────────
let sawInConstructor = 'not run';
const bandage = (): DynamicModule => {
  @Injectable()
  class Records {
    constructor(@Inject(forwardRef(() => Billing)) readonly billing: Billing) {
      try {
        sawInConstructor = this.billing.describe(); // use the dependency while the graph is still being built
      } catch (err) {
        sawInConstructor = `${err instanceof Error ? err.constructor.name : 'Error'}: ${firstLine(err)}`;
      }
    }
    status() {
      return 'signed';
    }
  }
  @Injectable()
  class Billing {
    constructor(@Inject(forwardRef(() => Records)) readonly records: Records) {}
    describe() {
      return `billing sees records: ${this.records.status()}`;
    }
  }
  return { module: class Bandaged {}, providers: [Records, Billing] };
};

// ── D. the fix: Claims owns a port; Encounters depends on nothing of Claims ──
interface EncounterLedger {
  isSigned(id: string): boolean;
  markBilled(id: string): void;
}
const LEDGER = Symbol('EncounterLedger');
class Encounters {
  private readonly billed = new Set<string>();
  isSigned(_id: string) {
    return true;
  }
  markBilled(id: string) {
    this.billed.add(id);
  }
}
class Claims {
  constructor(private readonly ledger: EncounterLedger) {}
  submit(id: string) {
    if (!this.ledger.isSigned(id)) throw new Error('not signed');
    this.ledger.markBilled(id);
    return 'submitted';
  }
}
@Module({ providers: [{ provide: Encounters, useFactory: () => new Encounters() }], exports: [Encounters] })
class EncountersModule {}
@Module({
  imports: [EncountersModule],
  providers: [
    { provide: LEDGER, useFactory: (e: Encounters): EncounterLedger => ({ isSigned: (id) => e.isSigned(id), markBilled: (id) => e.markBilled(id) }), inject: [Encounters] },
    { provide: Claims, useFactory: (l: EncounterLedger) => new Claims(l), inject: [LEDGER] },
  ],
})
class ClaimsModule {}

export async function runCycleDrill(): Promise<Record<'A1' | 'A2' | 'B' | 'C' | 'D', { outcome: string; detail: string }>> {
  const A1 = await attempt(cycleA(RECORDS, BILLING));
  const A2 = await attempt(cycleA('EncounterRecords', 'ClaimBilling'));
  const B = await attempt(cycleB);
  const C = await attempt(bandage);
  C.detail = `a constructor that touches its forwardRef'd dependency sees: ${sawInConstructor}`;
  const D = await attempt(() => ClaimsModule);
  return { A1, A2, B, C, D };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await runCycleDrill();
  console.log(`cycle drill · @nestjs/core ${'12.5.0'}\n`);
  console.log(`A1. Claims ⇄ Encounters, symbol tokens → ${r.A1.outcome}\n     ${r.A1.detail}   ← Nest's own message crashed`);
  console.log(`A2. Claims ⇄ Encounters, string tokens → ${r.A2.outcome}\n     ${r.A2.detail}`);
  console.log(`B. Claims ⇄ Encounters, class tokens   → ${r.B.outcome}\n     ${r.B.detail}`);
  console.log(`C. bandage: forwardRef on both sides   → ${r.C.outcome}\n     ${r.C.detail}`);
  console.log(`D. fix: Claims owns an EncounterLedger port; Encounters imports nothing of Claims → ${r.D.outcome}`);
}
