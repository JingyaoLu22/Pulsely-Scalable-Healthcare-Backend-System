/**
 * Pulsely's GraphQL schema: the SDL file (api/graphql/schema.graphql) is the
 * contract, built as-is; resolvers are attached to its fields (Ch 12).
 *
 * The engine hands a resolver its parent and context as `unknown` (they are
 * whatever the previous resolver returned): an internal boundary in Ch 9's sense.
 * So parents are small NODE classes and every resolver narrows with `instanceof`
 * rather than casting.
 *
 * DATALOADERS (book §4): a list of M encounters asks for M patients and M lab
 * orders; resolved field by field that is M+1 queries and M RPCs. A loader
 * collects every key requested in one tick and makes ONE call. Loaders must be
 * REQUEST-SCOPED: they memoize, and authorization lives in their batch functions,
 * so a shared loader answers one clinician's query with another clinician's
 * authorization (labs/ch12 + tests: the leak, reproduced, in 'singleton' mode).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import DataLoader from 'dataloader';
import { buildSchema, isObjectType, type GraphQLSchema } from 'graphql';
import { ProblemError } from '../../lib/problem.js';
import type { Patient } from '../../v0/store.js';
import type { Actor } from '../actor.js';
import type { Encounter } from '../domain/encounters.js';
import type { WireOrder } from '../orders-client.js';
import type { BackendLog, encounterRepo, ordersGateway, patientRepo } from './backend.js';

export const MAX_FIRST = 50;
export type LoaderMode = 'request' | 'none' | 'singleton';

// ── the nodes: what resolvers return; default resolvers read their fields ───────
export class PatientNode {
  readonly id: string;
  readonly name: string;
  readonly mrn: string;
  readonly birthDate: string;
  constructor(p: Patient) {
    [this.id, this.name, this.mrn, this.birthDate] = [p.id, p.name, p.mrn, p.birthDate];
  }
}
export class EncounterNode {
  readonly id: string;
  readonly reason: string;
  readonly status: string;
  readonly scheduledFor: string;
  readonly patientId: string;
  readonly labOrderId: string | null;
  constructor(e: Encounter) {
    [this.id, this.reason, this.status, this.scheduledFor] = [e.id, e.reason, e.status, e.scheduledFor.toISOString()];
    [this.patientId, this.labOrderId] = [e.patientId, e.labOrderId];
  }
}
export class LabResultNode {
  readonly flag: string;
  constructor(
    readonly valueNum: number | null,
    readonly unit: string,
    readonly referenceHigh: number | null,
    readonly resultedAt: string,
  ) {
    this.flag = valueNum !== null && referenceHigh !== null && valueNum > referenceHigh ? 'H' : 'N';
  }
}
export class LabOrderNode {
  readonly id: string;
  readonly testName: string;
  readonly code: string;
  readonly status: string;
  readonly result: LabResultNode | null;
  readonly patientId: string;
  constructor(o: WireOrder) {
    [this.id, this.testName, this.code, this.status, this.patientId] = [o.id ?? '', o.testName ?? '', o.code ?? '', o.status ?? '', o.patientId ?? ''];
    // proto3 `optional`: valueNum is ABSENT, not 0, until resulted (the wire keeps that distinction for us)
    this.result = o.resultedAt ? new LabResultNode(o.valueNum ?? null, o.unit ?? '', o.referenceHigh ?? null, o.resultedAt) : null;
  }
}

export interface Loaders {
  patient: { load(id: string): Promise<PatientNode | null> };
  labOrder: { load(id: string): Promise<LabOrderNode | null> };
  upcomingByPatient: { load(patientId: string): Promise<Encounter[]> };
}

export interface Repos {
  patients: ReturnType<typeof patientRepo>;
  encounters: ReturnType<typeof encounterRepo>;
  orders: ReturnType<typeof ordersGateway> | undefined;
}

/** What every resolver gets. A class, so resolvers can narrow `unknown` with instanceof. */
export class GraphqlRequestContext {
  constructor(
    readonly actor: Actor,
    readonly log: BackendLog,
    readonly repos: Repos,
    readonly loaders: Loaders,
  ) {}
}

/** Batched, memoized, authorized: one call per kind of data per tick. */
export function batchedLoaders(actor: Actor, repos: Repos): Loaders {
  return {
    patient: new DataLoader<string, PatientNode | null>(async (ids) =>
      (await repos.patients.findByIds(ids)).map((p, i) => (p && actor.careTeam.has(ids[i] ?? '') ? new PatientNode(p) : null)),
    ),
    labOrder: new DataLoader<string, LabOrderNode | null>(async (ids) => {
      if (!repos.orders) throw new ProblemError('upstream-unavailable', 'the orders service is not configured');
      const found = await repos.orders.batchGetOrders(ids);
      return ids.map((id) => {
        const o = found.get(id);
        return o && actor.careTeam.has(o.patientId ?? '') ? new LabOrderNode(o) : null; // defense in depth
      });
    }),
    upcomingByPatient: new DataLoader<string, Encounter[]>(async (ids) => {
      const byPatient = await repos.encounters.upcomingForPatients(ids, MAX_FIRST);
      return ids.map((id) => (actor.careTeam.has(id) ? (byPatient.get(id) ?? []) : []));
    }),
  };
}

/** The naive resolution: one backend call per parent (the N+1, kept for the drill). */
export function unbatchedLoaders(actor: Actor, repos: Repos): Loaders {
  return {
    patient: {
      load: async (id) => {
        const p = await repos.patients.findById(id);
        return p && actor.careTeam.has(id) ? new PatientNode(p) : null;
      },
    },
    labOrder: {
      load: async (id) => {
        if (!repos.orders) throw new ProblemError('upstream-unavailable', 'the orders service is not configured');
        const o = await repos.orders.getOrder(id);
        return o && actor.careTeam.has(o.patientId ?? '') ? new LabOrderNode(o) : null;
      },
    },
    upcomingByPatient: { load: async (id) => (actor.careTeam.has(id) ? ((await repos.encounters.upcomingForPatients([id], MAX_FIRST)).get(id) ?? []) : []) },
  };
}

/** LAB ONLY: "reuse the loaders, it's faster". Module-level, created by whichever request came first. THE BUG. */
let sharedLoaders: Loaders | undefined;
export function loadersFor(mode: LoaderMode, actor: Actor, repos: Repos): Loaders {
  if (mode === 'none') return unbatchedLoaders(actor, repos);
  if (mode === 'singleton') return (sharedLoaders ??= batchedLoaders(actor, repos));
  return batchedLoaders(actor, repos);
}
export function resetSharedLoaders(): void {
  sharedLoaders = undefined;
}

// ── resolvers ───────────────────────────────────────────────────────────────
const ctxOf = (c: unknown): GraphqlRequestContext => {
  if (!(c instanceof GraphqlRequestContext)) throw new Error('resolver called without a Pulsely request context');
  return c;
};
const firstOf = (args: Record<string, unknown>, def: number): number => {
  const first = typeof args.first === 'number' ? args.first : def;
  if (first < 0 || first > MAX_FIRST) throw new ProblemError('validation', `first must be between 0 and ${MAX_FIRST}`);
  return first;
};

type Resolver = (source: unknown, args: Record<string, unknown>, context: unknown) => unknown;
const RESOLVERS: Record<string, Record<string, Resolver>> = {
  Query: {
    worklist: async (_s, args, c) => {
      const ctx = ctxOf(c);
      return (await ctx.repos.encounters.worklist(ctx.actor.careTeam, firstOf(args, 20))).map((e) => new EncounterNode(e));
    },
    patient: (_s, args, c) => (typeof args.id === 'string' ? ctxOf(c).loaders.patient.load(args.id) : null),
  },
  Encounter: {
    patient: async (s, _a, c) => {
      if (!(s instanceof EncounterNode)) return null;
      const p = await ctxOf(c).loaders.patient.load(s.patientId);
      if (!p) throw new Error(`encounter ${s.id} lost its patient`); // non-null field: an inconsistency, never silently null
      return p;
    },
    labOrder: (s, _a, c) => (s instanceof EncounterNode && s.labOrderId ? ctxOf(c).loaders.labOrder.load(s.labOrderId) : null),
  },
  Patient: {
    encounters: async (s, args, c) => {
      if (!(s instanceof PatientNode)) return [];
      const list = await ctxOf(c).loaders.upcomingByPatient.load(s.id);
      return list.slice(0, firstOf(args, 10)).map((e) => new EncounterNode(e));
    },
  },
};

/** api/graphql/schema.graphql from the repo root (tsx), from dist/ (compiled), or the CWD. */
export function sdlPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const found = [path.resolve(process.cwd(), 'api/graphql/schema.graphql'), path.resolve(here, '../../../api/graphql/schema.graphql'), path.resolve(here, '../../../../api/graphql/schema.graphql')].find((p) =>
    fs.existsSync(p),
  );
  if (!found) throw new Error('cannot find api/graphql/schema.graphql');
  return found;
}

export function buildPulselySchema(sdl = fs.readFileSync(sdlPath(), 'utf8')): GraphQLSchema {
  const schema = buildSchema(sdl);
  for (const [typeName, fields] of Object.entries(RESOLVERS)) {
    const type = schema.getType(typeName);
    if (!isObjectType(type)) throw new Error(`schema has no object type ${typeName}`);
    for (const [fieldName, resolve] of Object.entries(fields)) {
      const field = type.getFields()[fieldName];
      if (!field) throw new Error(`schema has no field ${typeName}.${fieldName}`); // SDL and resolvers must agree, at boot
      field.resolve = resolve;
    }
  }
  return schema;
}
