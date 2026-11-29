/**
 * Ch 14: the architecture as FITNESS TESTS (book §8: "make 'is every chart-access
 * route guarded?' an auditable property"). Read back from the code's own metadata:
 *   1. the Nest routes ARE the published contract (same operations as api/openapi.yaml)
 *   2. each route's policy (cost, budget, fail-open/closed, who) equals the node:http router's
 *   3. deny by default: every handler declares @Roles or @Public
 *   4. every constructor parameter is injected EXPLICITLY (no reliance on design:paramtypes,
 *      which this toolchain does not emit; labs/ch14/erasure-drill.ts)
 *   5. dependencies point inward: the Claims domain and the use cases import no framework,
 *      no adapter, no HTTP
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { AppModule } from '../../src/nest/app.module.js';
import { ROLES, ROUTE_POLICY, type Role, type RoutePolicy } from '../../src/nest/http/route.js';
import { AuthGuard, NegotiationGuard, RateLimitGuard } from '../../src/nest/http/guards.js';
import { JsonBodyPipe, QueryPipe, RawBodyPipe } from '../../src/nest/http/pipes.js';
import { ProblemFilter } from '../../src/nest/http/problem.filter.js';
import { RuntimeResources } from '../../src/nest/core.module.js';
import { composeServices } from '../../src/modules/compose.js';
import { contractRouter } from '../../src/v1/resources.js';
import { createStore } from '../../src/v0/store.js';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import { createClearinghouse } from '../../src/v1/clearinghouse.js';
import { IdempotencyStore } from '../../src/v1/idempotency.js';
import { CursorCodec } from '../../src/v1/cursor.js';
import { DeprecationTracker } from '../../src/v1/deprecations.js';
import { v1Options } from '../helpers/v1-server.js';

type Ctor = abstract new (...args: never[]) => unknown;
const isCtor = (v: unknown): v is Ctor => typeof v === 'function';

/** Every module reachable from AppModule (dynamic modules included), and their controllers. */
function controllers(): Ctor[] {
  const root = AppModule.fromOptions(v1Options().options);
  const seen = new Set<unknown>();
  const out = new Set<Ctor>();
  const visit = (m: unknown) => {
    if (seen.has(m)) return;
    seen.add(m);
    const cls = typeof m === 'object' && m !== null && 'module' in m ? m.module : m;
    const dyn = typeof m === 'object' && m !== null ? m : {};
    for (const c of [...(Reflect.getMetadata('controllers', cls as object) ?? []), ...('controllers' in dyn && Array.isArray(dyn.controllers) ? dyn.controllers : [])]) if (isCtor(c)) out.add(c); // boundary-ok: metadata read
    for (const i of [...(Reflect.getMetadata('imports', cls as object) ?? []), ...('imports' in dyn && Array.isArray(dyn.imports) ? dyn.imports : [])]) visit(i); // boundary-ok: metadata read
  };
  visit(root);
  return [...out];
}

interface Handler {
  where: string;
  policy: RoutePolicy | undefined;
  roles: Role[] | undefined;
  routed: boolean;
}
function handlers(): Handler[] {
  const out: Handler[] = [];
  for (const c of controllers()) {
    const proto: object = c.prototype;
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') continue;
      const fn: unknown = Reflect.get(proto, name);
      if (typeof fn !== 'function') continue;
      out.push({
        where: `${c.name}.${name}`,
        policy: Reflect.getMetadata(ROUTE_POLICY, fn),
        roles: Reflect.getMetadata(ROLES, fn),
        routed: Reflect.getMetadata('path', fn) !== undefined, // Nest's PATH_METADATA
      });
    }
  }
  return out;
}

const spec: { paths: Record<string, Record<string, unknown>> } = parse(fs.readFileSync('api/openapi.yaml', 'utf8'));
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
const published = Object.entries(spec.paths)
  .flatMap(([template, item]) => Object.keys(item).filter((m) => METHODS.includes(m)).map((m) => `${m.toUpperCase()} ${template}`))
  .sort();

describe('Ch 14: the architecture, read back from the code', () => {
  it('1. the Nest contract routes are exactly the published operations', () => {
    const nest = handlers()
      .flatMap((h) => (h.policy ? [`${h.policy.method} ${h.policy.template}`] : []))
      .sort();
    expect(nest).toEqual(published);
  });

  it('2. each operation’s policy equals the node:http router’s (cost, budget, limiter failure mode, anon tier, who)', () => {
    const node = contractRouter({
      store: createStore(),
      clinical: createClinicalStore(),
      idempotency: new IdempotencyStore(),
      services: composeServices({ store: createStore(), clinical: createClinicalStore(), clearinghouse: createClearinghouse(0) }),
      cursors: CursorCodec.ephemeral(),
      deprecations: new DeprecationTracker(),
      webhooks: undefined,
      maxBodyBytes: 1024,
      reasonGate: 'safe',
    });
    const byOp = new Map(node.entries().map((e) => [`${e.method} ${e.template}`, e.meta]));
    const roleOf = { clinician: ['clinician'], principal: ['clinician', 'partner'] } as const;
    for (const h of handlers()) {
      if (!h.policy) continue;
      const meta = byOp.get(`${h.policy.method} ${h.policy.template}`);
      expect(meta, h.where).toBeDefined();
      expect({ cost: h.policy.cost, budget: h.policy.budget, onLimiterFailure: h.policy.onLimiterFailure, anonTier: h.policy.anonTier }, h.where).toEqual({
        cost: meta?.cost,
        budget: meta?.budget,
        onLimiterFailure: meta?.onLimiterFailure,
        anonTier: meta?.anonTier,
      });
      expect(h.roles, h.where).toEqual(meta?.auth ? [...roleOf[meta.auth]] : []);
    }
  });

  it('3. deny by default: every routed handler declares @Roles or @Public', () => {
    const undeclared = handlers().filter((h) => h.routed && h.roles === undefined);
    expect(undeclared.map((h) => h.where)).toEqual([]);
  });

  it('4. every constructor parameter of every Nest class is injected explicitly (@Inject)', () => {
    const classes: Ctor[] = [...controllers(), RateLimitGuard, AuthGuard, NegotiationGuard, ProblemFilter, QueryPipe, JsonBodyPipe, RawBodyPipe, RuntimeResources];
    const missing = classes.filter((c) => c.length !== (Reflect.getMetadata('self:paramtypes', c) ?? []).length).map((c) => c.name); // Nest's SELF_DECLARED_DEPS_METADATA
    expect(missing).toEqual([]);
  });

  it('5. dependencies point inward: the Claims domain + use case, and every service, import no framework, adapter or HTTP', () => {
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const inner = files('src/modules').filter((f) => /\/(domain|application)\//.test(f) || /\.service\.ts$/.test(f));
    expect(inner.length).toBeGreaterThan(8);
    const offenders = inner.flatMap((f) =>
      [...fs.readFileSync(f, 'utf8').matchAll(/from '([^']+)'/g)]
        .map((m) => m[1] ?? '')
        .filter((imp) => /^@nestjs|^express|^node:http$|\/infra\/|\/http\/|\/nest\/|\.module\.js$|\/v1\/(app|resources|http|actor)\.js$/.test(imp))
        .map((imp) => `${f} → ${imp}`),
    );
    expect(offenders).toEqual([]);
  });
});
