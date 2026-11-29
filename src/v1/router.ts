/**
 * A route table: (method + path template) → (spec, handler) (Ch 10 §4 "routing
 * mechanics"; Ch 11 adds the spec).
 *
 * METHOD semantics (Ch 10):
 *   - a path that matches with a method the resource doesn't support is a 405
 *     with `Allow` ("this resource exists, the verb doesn't"), not a 404;
 *   - HEAD is answered wherever GET is (RFC 9110 §9.3.2), when built with `autoHead`.
 *
 * The SPEC (Ch 11): every route DECLARES
 *   - its query schema, parsed BEFORE the handler runs: the handler receives a
 *     typed `query`, never `url.searchParams`; a bad or unknown parameter is a 400
 *     with field-level issues (the book's validation "middleware", without a framework);
 *   - its rate-limit cost and budget, and what happens if the limiter itself fails.
 *
 * Templates are written exactly as in api/openapi.yaml (`/encounters/{encounterId}`),
 * so a test can prove the server's routes and the published contract are the
 * same set, and the template is the metrics label (one series per route, not per id).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import { ProblemError } from '../lib/problem.js';
import { authenticate, type AuthRequirement } from './actor.js';
import { parseQuery } from './boundary.js';
import type { Budget, Tier } from './rate-limit.js';

export interface BaseContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** Values of the template's `{params}`, in order. */
  params: readonly string[];
}
export interface RouteContext<Q> extends BaseContext {
  /** The parsed query: the schema's OUTPUT type. */
  query: Q;
}

export interface RouteSpec<Q> {
  /** Query parameters (a strict schema on contract routes: unknown parameters are rejected). */
  query: z.ZodType<Q>;
  /** Rate-limit tokens per call (ADR-011): point read 1, list 2, search 5. Default 1. */
  cost?: number;
  /** Read or write allowance. Default: GET/HEAD read, everything else write. */
  budget?: Budget;
  /** If the limiter's store is unavailable: serve anyway ('open', default) or refuse with 503 ('closed'). */
  onLimiterFailure?: 'open' | 'closed';
  /** The tier for callers WITHOUT a session (still keyed per IP). Default 'anon'; a partner-facing ingress uses 'partner'. */
  anonTier?: Tier;
  /**
   * Ch 13: who the route admits, checked BEFORE the query is validated (book §8:
   * rate-limit → authenticate → authorize → validate → handle). Absent: public.
   */
  auth?: AuthRequirement;
}

/** What the dispatcher needs to know before running the route (rate limiting). */
export interface RouteMeta {
  template: string;
  cost: number;
  budget: Budget;
  onLimiterFailure: 'open' | 'closed';
  anonTier?: Tier;
  auth?: AuthRequirement;
}

interface Route {
  method: string;
  template: string;
  pattern: RegExp;
  meta: RouteMeta;
  /** The validation link alone: parse the query (400) and discard the result. */
  validate: (c: BaseContext) => void;
  /** Validate (again: it is pure and cheap) and handle, with the typed query. */
  run: (c: BaseContext) => Promise<void>;
}

/** One route, as a framework adapter needs it (Ch 13: the Express service mounts these link by link). */
export type RouteEntry = Pick<Route, 'method' | 'template' | 'meta' | 'validate' | 'run'>;

export interface RouteMatch {
  meta: RouteMeta;
  params: string[];
  /** Validate the query, then run the handler. */
  run: (c: BaseContext) => Promise<void>;
}

/** `/a/{id}/b` → /^\/a\/([^/]+)\/b$/. A parameter is one non-empty path segment. */
export function compileTemplate(template: string): RegExp {
  const parts = template.split(/\{[A-Za-z][A-Za-z0-9]*\}/);
  return new RegExp(`^${parts.map((p) => p.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('([^/]+)')}$`);
}

export class Router {
  private readonly table: Route[] = [];
  constructor(private readonly opts: { autoHead?: boolean } = {}) {}

  on<Q>(method: string, template: string, spec: RouteSpec<Q>, handler: (c: RouteContext<Q>) => Promise<void>): this {
    const budget = spec.budget ?? (method === 'GET' || method === 'HEAD' ? 'read' : 'write');
    this.table.push({
      method,
      template,
      pattern: compileTemplate(template),
      meta: {
        template,
        cost: spec.cost ?? 1,
        budget,
        onLimiterFailure: spec.onLimiterFailure ?? 'open',
        ...(spec.anonTier ? { anonTier: spec.anonTier } : {}),
        ...(spec.auth ? { auth: spec.auth } : {}),
      },
      validate: (c) => void parseQuery(spec.query, Object.fromEntries(c.url.searchParams)),
      // the schema and the handler are closed over together, so `query` is typed as Q without a cast
      run: (c) => handler({ ...c, query: parseQuery(spec.query, Object.fromEntries(c.url.searchParams)) }),
    });
    return this;
  }

  /** The template that owns this path, whatever the method (for metrics labels of 405s). */
  templateFor(path: string): string | undefined {
    return this.table.find((r) => r.pattern.test(path))?.template;
  }

  /** Every route, for a framework adapter (Ch 13). */
  entries(): RouteEntry[] {
    return this.table.map(({ method, template, meta, validate, run }) => ({ method, template, meta, validate, run }));
  }

  /** Every (method, template) pair, for the spec-conformance test. */
  routes(): Array<{ method: string; template: string; cost: number; budget: Budget; onLimiterFailure: 'open' | 'closed' }> {
    return this.table.map(({ method, meta }) => ({ method, ...meta }));
  }

  /**
   * The route for (method, path); `undefined` when no route has this PATH at
   * all (the caller falls through). Throws a 405 ProblemError when the path is
   * known but the method isn't.
   */
  match(method: string, path: string): RouteMatch | undefined {
    const onPath = this.table.filter((r) => r.pattern.test(path));
    if (onPath.length === 0) return undefined;
    const wanted = method === 'HEAD' && this.opts.autoHead && !onPath.some((r) => r.method === 'HEAD') ? 'GET' : method;
    const route = onPath.find((r) => r.method === wanted);
    if (!route) {
      const methods = new Set(onPath.map((r) => r.method));
      if (this.opts.autoHead && methods.has('GET')) methods.add('HEAD');
      const allow = [...methods].join(', ');
      throw new ProblemError('method-not-allowed', `${method} is not supported on ${path}; use ${allow}`, {}, { Allow: allow });
    }
    const m = route.pattern.exec(path);
    return { meta: route.meta, params: m ? m.slice(1).map((g) => g ?? '') : [], run: route.run };
  }

  /** Ch 13: the authentication link for a matched route (the node:http dispatcher calls it before validation). */
  static authenticate(req: IncomingMessage, meta: RouteMeta): void {
    if (meta.auth) authenticate(req, meta.auth);
  }
}
