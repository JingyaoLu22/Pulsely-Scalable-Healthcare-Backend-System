/**
 * Idempotency keys for unsafe writes (Ch 10 §4, Ex 2), the CONTRACT-level
 * pattern. (The delivery theory behind it, at-least-once vs exactly-once, and the
 * durable, concurrent dedup store are Ch 25's; borrowed on credit here.)
 *
 * The record mirrors the book's `idempotency_keys` table:
 *   (principal_id, key) → request_hash, state (in_flight | done), stored response, created_at
 *
 *   begin(): miss                         → 'new' (record now IN FLIGHT)
 *            hit, same hash, done         → 'replay' the STORED response (no re-execution)
 *            hit, same hash, in flight    → 'in-flight' (409: your first one is still running)
 *            hit, DIFFERENT hash          → 'mismatch' (422: key reused for another request)
 *            caller over quota            → 'quota' (429)
 *
 * Security (§8): keys are scoped to the authenticated principal (one caller can
 * neither replay nor collide with another's key); a TTL and a per-principal cap
 * stop the store itself being a memory DoS.
 *
 * DELIBERATELY in memory and per process: two v1 instances would not share it.
 * Ch 25 makes it a table updated in the same transaction as the claim.
 */
import { createHash } from 'node:crypto';

export interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

interface IdempotencyRecord {
  requestHash: string;
  state: 'in_flight' | 'done';
  response?: StoredResponse;
  createdAt: number;
}

export type BeginResult =
  | { kind: 'new' }
  | { kind: 'replay'; response: StoredResponse }
  | { kind: 'in-flight' }
  | { kind: 'mismatch' }
  | { kind: 'quota' };

export interface IdempotencyOptions {
  ttlMs?: number;
  maxKeysPerPrincipal?: number;
  now?: () => number;
}

/**
 * Outcome counters since start (served on /metrics). The book's §5 dashboard:
 * `replay` and `inFlight` rising = clients are retrying (a flaky network or a
 * retry storm); `mismatch` rising = a client bug (one key, two bodies).
 */
export interface IdempotencyStats {
  new: number;
  replay: number;
  inFlight: number;
  mismatch: number;
  quota: number;
  /** Keys currently held, all principals. */
  keys: number;
}

export class IdempotencyStore {
  private readonly byPrincipal = new Map<string, Map<string, IdempotencyRecord>>();
  private readonly ttlMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly counts = { new: 0, replay: 0, inFlight: 0, mismatch: 0, quota: 0 };

  constructor(o: IdempotencyOptions = {}) {
    this.ttlMs = o.ttlMs ?? 24 * 60 * 60 * 1000;
    this.maxKeys = o.maxKeysPerPrincipal ?? 1000;
    this.now = o.now ?? Date.now;
  }

  begin(principal: string, key: string, requestHash: string): BeginResult {
    const result = this.decide(principal, key, requestHash);
    this.counts[result.kind === 'in-flight' ? 'inFlight' : result.kind]++;
    return result;
  }

  private decide(principal: string, key: string, requestHash: string): BeginResult {
    const keys = this.keysOf(principal);
    const existing = keys.get(key);
    if (existing && this.now() - existing.createdAt < this.ttlMs) {
      if (existing.requestHash !== requestHash) return { kind: 'mismatch' };
      if (existing.state === 'in_flight' || !existing.response) return { kind: 'in-flight' };
      return { kind: 'replay', response: existing.response };
    }
    if (existing) keys.delete(key); // expired: the key may be reused
    if (keys.size >= this.maxKeys) this.sweep(keys);
    if (keys.size >= this.maxKeys) return { kind: 'quota' };
    // Synchronous check-and-set: no await between the lookup and this write, so
    // in ONE process (run-to-completion, Ch 9) two requests cannot both see "miss".
    keys.set(key, { requestHash, state: 'in_flight', createdAt: this.now() });
    return { kind: 'new' };
  }

  /** Store the final response (any status < 500: a retry would get the same answer). */
  complete(principal: string, key: string, response: StoredResponse): void {
    const rec = this.keysOf(principal).get(key);
    if (rec) {
      rec.state = 'done';
      rec.response = response;
    }
  }

  /** A 5xx or a crash: forget the key so the client's retry can run for real. */
  release(principal: string, key: string): void {
    this.keysOf(principal).delete(key);
  }

  size(principal: string): number {
    return this.keysOf(principal).size;
  }

  /**
   * The cleanup job (§5 "pick a TTL, run a cleanup job"): drop expired keys of
   * EVERY principal. Without it, a caller who never comes back keeps its keys
   * forever; the per-principal sweep in begin() only runs when that caller does.
   * Returns how many keys were removed.
   */
  sweepExpired(): number {
    let removed = 0;
    for (const [principal, keys] of this.byPrincipal) {
      const before = keys.size;
      this.sweep(keys);
      removed += before - keys.size;
      if (keys.size === 0) this.byPrincipal.delete(principal);
    }
    return removed;
  }

  stats(): IdempotencyStats {
    let keys = 0;
    for (const k of this.byPrincipal.values()) keys += k.size;
    return { ...this.counts, keys };
  }

  private keysOf(principal: string): Map<string, IdempotencyRecord> {
    let keys = this.byPrincipal.get(principal);
    if (!keys) this.byPrincipal.set(principal, (keys = new Map()));
    return keys;
  }

  private sweep(keys: Map<string, IdempotencyRecord>): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [k, r] of keys) if (r.createdAt <= cutoff) keys.delete(k);
  }
}

/** JSON with object keys sorted at every level, so `{a,b}` and `{b,a}` fingerprint the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The request fingerprint: method + path + canonical body. A key is bound to ONE request. */
export function requestFingerprint(method: string, path: string, body: unknown): string {
  return createHash('sha256').update(`${method}\n${path}\n${canonicalJson(body)}`).digest('hex');
}
