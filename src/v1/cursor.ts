/**
 * Keyset cursors: OPAQUE, SIGNED and SCOPED (Ch 11 §4, §8).
 *
 *   cursor = base64url(JSON payload) "." base64url(HMAC-SHA256(secret, payload))
 *   payload = { v: 1, s: sort name, k: sort-key tuple of the last row served,
 *               q: fingerprint of the resource + filters, u: principal it was issued to }
 *
 * - Opaque: clients echo it back and nothing else, so its insides are ours to
 *   change (Ch 10's `{after}` became this, and only in-flight cursors noticed).
 * - Signed: a client can't hand-craft `k` to probe "everything after (ts, id)
 *   of my choosing". The signature is compared in CONSTANT TIME (timingSafeEqual):
 *   an early-exit `===` leaks how many leading bytes were right, one byte at a time.
 *   (The cryptographic why is Ch 31.)
 * - Scoped: a cursor issued to Dr. Reyes for `/encounters?sort=new` is refused
 *   for another principal, another sort, or other filters. Visibility is still
 *   enforced on every page (care team), so this is defense in depth, and it also
 *   stops a cursor being replayed into a query it doesn't describe.
 *
 * Every failure is the same 400 "invalid cursor": telling a prober WHICH check
 * failed (signature vs scope vs shape) would help them.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ProblemError } from '../lib/problem.js';
import { canonicalJson } from './idempotency.js';

export type KeyPart = string | number;
export type KeyTuple = readonly KeyPart[];

const Payload = z.strictObject({
  v: z.literal(1),
  s: z.string().min(1).max(40),
  k: z.array(z.union([z.string().max(200), z.number().finite()])).min(1).max(4),
  q: z.string().regex(/^[0-9a-f]{16}$/),
  u: z.string().min(1).max(200),
});
export type CursorPayload = z.output<typeof Payload>;
export type CursorScope = Pick<CursorPayload, 's' | 'q' | 'u'>;

/** What a cursor is allowed to address: resource + filters, so `?status=active` cursors don't work on `?status=cancelled`. */
export function queryFingerprint(resource: string, filters: Record<string, unknown>): string {
  return createHash('sha256').update(`${resource}\n${canonicalJson(filters)}`).digest('hex').slice(0, 16);
}

export class CursorCodec {
  /** Decode failures since start: a spike is a client bug or someone probing (book §5). */
  failures = 0;
  private readonly secret: Buffer;

  constructor(secret: string | Buffer) {
    this.secret = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : secret;
    if (this.secret.length < 32) throw new Error('cursor secret must be at least 32 bytes');
  }

  /** A per-process random secret: fine for one instance; cursors then die on restart and don't cross instances. */
  static ephemeral(): CursorCodec {
    return new CursorCodec(randomBytes(32));
  }

  encode(p: CursorPayload): string {
    const payload = Buffer.from(JSON.stringify(p), 'utf8').toString('base64url');
    return `${payload}.${this.sign(payload)}`;
  }

  /** The sort-key tuple to continue AFTER, or a 400 for any cursor this request may not use. */
  decode(raw: string, scope: CursorScope): KeyTuple {
    const fail = (): never => {
      this.failures++;
      throw new ProblemError('bad-request', 'invalid cursor', {
        issues: [{ path: 'cursor', code: 'invalid_cursor', message: 'pass back a nextCursor from this same query, unmodified' }],
      });
    };
    const dot = raw.indexOf('.');
    if (dot <= 0 || raw.length > 1024) return fail();
    const payload = raw.slice(0, dot);
    const given = Buffer.from(raw.slice(dot + 1), 'base64url');
    const expected = Buffer.from(this.sign(payload), 'base64url');
    // length first (timingSafeEqual throws on unequal lengths), then constant-time bytes
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return fail();
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return fail();
    }
    const r = Payload.safeParse(json); // signed by us, still parsed: the schema is the type
    if (!r.success || r.data.s !== scope.s || r.data.q !== scope.q || r.data.u !== scope.u) return fail();
    return r.data.k;
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url');
  }
}
