/**
 * The parse gate (Ch 9 §2): the one place the compile-time world and the runtime
 * world are allowed to disagree, and the place where they are made to agree.
 *
 *   bytes ──[content-type]──[UTF-8 + JSON.parse → unknown]──[schema.safeParse]──▶ domain type
 *                 415                     400                       400 + issues
 *
 * Everything that enters through here is `unknown` until a schema has parsed
 * it. Handlers receive the schema's OUTPUT type and never see raw input.
 * (Error bodies are ad hoc `{ error, issues }` until Ch 10's problem+json.)
 */
import type { IncomingHttpHeaders } from 'node:http';
import type { z } from 'zod';

export interface Issue {
  /** Dotted path into the body, e.g. `units` or `entry.3.code`; `(body)` for the root. */
  path: string;
  code: string;
  message: string;
}

export type Gate<T> = { ok: true; value: T } | { ok: false; status: 400 | 415; error: string; issues: Issue[] };

export function issuesOf(error: z.ZodError): Issue[] {
  return error.issues.map((i) => ({ path: i.path.length ? i.path.map(String).join('.') : '(body)', code: i.code, message: i.message }));
}

/** Parse any unknown value (query param, env var, JSON body) through a schema. */
export function parseWith<S extends z.ZodType>(schema: S, input: unknown): Gate<z.output<S>> {
  const r = schema.safeParse(input);
  return r.success ? { ok: true, value: r.data } : { ok: false, status: 400, error: 'validation failed', issues: issuesOf(r.error) };
}

/**
 * Body → schema output. The body is already size-capped by the HTTP layer
 * (readBody); that cap is what keeps JSON.parse itself bounded on the loop.
 */
export function parseJsonBody<S extends z.ZodType>(headers: IncomingHttpHeaders, body: Buffer, schema: S): Gate<z.output<S>> {
  const type = (String(headers['content-type'] ?? '').split(';')[0] ?? '').trim().toLowerCase();
  if (type !== 'application/json') {
    return { ok: false, status: 415, error: 'Content-Type must be application/json', issues: [] };
  }
  let raw: unknown; // ← JSON.parse returns `any`; we refuse it and take `unknown`
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return { ok: false, status: 400, error: 'body must be valid UTF-8 JSON', issues: [] };
  }
  return parseWith(schema, raw);
}
