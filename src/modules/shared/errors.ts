/**
 * The ProblemErrors the plain-layered modules throw directly (ADR-014: anemic
 * modules don't get a domain-error vocabulary of their own; the hexagonal Claims
 * module does, see src/modules/claims/domain/errors.ts).
 */
import type { z } from 'zod';
import { ProblemError } from '../../lib/problem.js';

export const notFound = (what: string) => new ProblemError('not-found', `no such ${what}`);

/** A well-formed body field that names something you cannot use: semantic, so 422 (never a 404: the URI exists). */
export const unknownRef = (path: string, code: string, message: string) =>
  new ProblemError('validation', `${path} does not refer to anything you can use`, { issues: [{ path, code, message }] });

/** A route parameter that fails its schema can't name anything: 404, not 400. */
export function idOr404<S extends z.ZodType>(schema: S, raw: string, what: string): z.output<S> {
  const r = schema.safeParse(raw);
  if (!r.success) throw notFound(what);
  return r.data;
}
