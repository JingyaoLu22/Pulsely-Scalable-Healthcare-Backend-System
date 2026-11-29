/**
 * POST /claims, made replay-safe (Ch 10 Ex 2), shared by every transport since Ch 14:
 *   key present? → fingerprint → begin(key) → new | replay | in-flight | mismatch | quota
 * Only a 'new' request runs. Its final response (any status < 500, domain errors
 * mapped first) is stored under the key, so a retry after a lost response gets the
 * SAME response and causes NO second submission.
 */
import { z } from 'zod';
import { PROBLEM_CONTENT_TYPE, problemDocument, ProblemError } from '../../../lib/problem.js';
import { parseQuery } from '../../../v1/boundary.js';
import { currentContext } from '../../../v1/context.js';
import { requestFingerprint, type IdempotencyStore, type StoredResponse } from '../../../v1/idempotency.js';
import { claimsProblem } from './problems.js';

export const IdempotencyKey = z.string().min(8).max(255).regex(/^[\x21-\x7E]+$/, 'visible ASCII only');

export async function submitIdempotently(o: {
  idempotency: IdempotencyStore;
  /** keys are scoped per caller */
  principal: string;
  keyHeader: string | string[] | undefined;
  /** the parsed JSON body (the fingerprint is over it) */
  raw: unknown;
  run: () => Promise<StoredResponse>;
}): Promise<{ stored: StoredResponse; replayed: boolean }> {
  if (o.keyHeader === undefined) throw new ProblemError('bad-request', 'POST /claims requires an Idempotency-Key header (a UUID per logical submission)');
  const key = parseQuery(IdempotencyKey, o.keyHeader, 'invalid Idempotency-Key header');
  const begin = o.idempotency.begin(o.principal, key, requestFingerprint('POST', '/claims', o.raw));
  switch (begin.kind) {
    case 'replay':
      return { stored: begin.response, replayed: true };
    case 'in-flight':
      throw new ProblemError('idempotency-in-flight', 'a request with this Idempotency-Key is still being processed; retry shortly', {}, { 'Retry-After': '1' });
    case 'mismatch':
      throw new ProblemError('idempotency-key-reused', 'this Idempotency-Key was already used for a different request', {
        issues: [{ path: 'Idempotency-Key', code: 'reused_with_different_body', message: 'use a new key for a new submission' }],
      });
    case 'quota':
      throw new ProblemError('too-many-requests', 'too many outstanding idempotency keys for this caller', {}, { 'Retry-After': '60' });
    case 'new':
      break;
  }
  let stored: StoredResponse;
  try {
    stored = await o.run();
  } catch (thrown) {
    const err = claimsProblem(thrown) ?? thrown;
    if (err instanceof ProblemError && err.status < 500) {
      // deterministic outcome: a retry of the same request deserves the same answer
      o.idempotency.complete(o.principal, key, {
        status: err.status,
        headers: { 'Content-Type': PROBLEM_CONTENT_TYPE, 'Cache-Control': 'no-store', ...err.headers },
        body: problemDocument(err.type, err.message, currentContext()?.requestId, err.extensions),
      });
    } else {
      o.idempotency.release(o.principal, key); // our failure: let the retry run for real
    }
    throw err;
  }
  o.idempotency.complete(o.principal, key, stored);
  return { stored, replayed: false };
}
