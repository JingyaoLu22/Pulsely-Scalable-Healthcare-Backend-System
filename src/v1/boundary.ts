/**
 * The parse gate (Ch 9) speaking the Ch 10 status policy. Every function here
 * either returns a value of the schema's OUTPUT type or THROWS a ProblemError,
 * which the single chokepoint in app.ts turns into application/problem+json:
 *
 *   bytes ──[Content-Type]──[UTF-8 + JSON.parse → unknown]──[schema]──▶ domain type
 *                415                       400                 422 + issues
 *   query ──────────────────────────────────────────────[schema]──▶ typed params
 *                                                            400 + issues
 */
import type { IncomingHttpHeaders } from 'node:http';
import type { z } from 'zod';
import { ProblemError } from '../lib/problem.js';

export interface Issue {
  /** Dotted path, e.g. `units` or `entry.3.code`; `(body)` for the root. */
  path: string;
  code: string;
  message: string;
}

export function issuesOf(error: z.ZodError): Issue[] {
  return error.issues.map((i) => ({ path: i.path.length ? i.path.map(String).join('.') : '(body)', code: i.code, message: i.message }));
}

/** A well-formed value that fails its schema: 422 with field-level issues. */
export function parseOrThrow<S extends z.ZodType>(schema: S, input: unknown, detail = 'the request body failed validation'): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw new ProblemError('validation', detail, { issues: issuesOf(r.error) });
  return r.data;
}

/**
 * Query parameters and request headers are part of the request's SYNTAX: a bad
 * one is a 400 (the request is malformed), not a 422 (a well-formed request
 * whose content is semantically invalid).
 */
export function parseQuery<S extends z.ZodType>(schema: S, input: unknown, detail = 'invalid query parameters'): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw new ProblemError('bad-request', detail, { issues: issuesOf(r.error) });
  return r.data;
}

/** Content-Type → UTF-8 → JSON. Returns `unknown`: nothing is a type until a schema says so. */
export function readJson(headers: IncomingHttpHeaders, body: Buffer): unknown {
  const type = (String(headers['content-type'] ?? '').split(';')[0] ?? '').trim().toLowerCase();
  if (type !== 'application/json') throw new ProblemError('unsupported-media-type', 'Content-Type must be application/json');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new ProblemError('bad-request', 'body must be valid UTF-8 JSON'); // could not even parse it
  }
}

export function parseJsonBody<S extends z.ZodType>(headers: IncomingHttpHeaders, body: Buffer, schema: S): z.output<S> {
  return parseOrThrow(schema, readJson(headers, body));
}
