/**
 * A route table: (method + path template) → handler (Ch 10 §4 "routing
 * mechanics"). It exists for METHOD semantics:
 *
 *   - a path that matches with a method the resource doesn't support is a 405
 *     with `Allow` ("this resource exists, the verb doesn't"), not a 404;
 *   - HEAD is answered wherever GET is (RFC 9110 §9.3.2: same headers, no body),
 *     when the table is built with `autoHead`.
 *
 * Templates are written exactly as in api/openapi.yaml (`/encounters/{encounterId}`),
 * so a test can prove the server's routes and the published contract are the
 * same set. The template, not the raw path, is also the metrics label: one
 * series per route, not one per encounter id (§5 "route template + status family").
 * (Express arrives in Ch 13; this is deliberately not a framework, just the dispatch rule.)
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ProblemError } from '../lib/problem.js';

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** Values of the template's `{params}`, in order. */
  params: readonly string[];
}
export type RouteHandler = (c: RouteContext) => Promise<void>;

interface Route {
  method: string;
  template: string;
  pattern: RegExp;
  handler: RouteHandler;
}

export interface RouteMatch {
  handler: RouteHandler;
  params: string[];
  template: string;
}

/** `/a/{id}/b` → /^\/a\/([^/]+)\/b$/. A parameter is one non-empty path segment. */
export function compileTemplate(template: string): RegExp {
  const parts = template.split(/\{[A-Za-z][A-Za-z0-9]*\}/);
  return new RegExp(`^${parts.map((p) => p.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('([^/]+)')}$`);
}

export class Router {
  private readonly table: Route[] = [];
  constructor(private readonly opts: { autoHead?: boolean } = {}) {}

  on(method: string, template: string, handler: RouteHandler): this {
    this.table.push({ method, template, pattern: compileTemplate(template), handler });
    return this;
  }

  /** The template that owns this path, whatever the method (for metrics labels of 405s). */
  templateFor(path: string): string | undefined {
    return this.table.find((r) => r.pattern.test(path))?.template;
  }

  /** Every (method, template) pair, for the spec-conformance test. */
  routes(): Array<{ method: string; template: string }> {
    return this.table.map(({ method, template }) => ({ method, template }));
  }

  /**
   * The handler for (method, path); `undefined` when no route has this PATH at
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
    return { handler: route.handler, params: m ? m.slice(1).map((g) => g ?? '') : [], template: route.template };
  }
}
