/**
 * Rate limiting as a BUDGET, not a wall (Ch 11 §4-§5, ADR-011 b).
 *
 * Algorithm: token bucket. Capacity C (the burst a client may spend at once),
 * refilled continuously at r tokens/s (the sustained rate). A request costs
 * `cost` tokens; if the bucket holds that many it is taken, otherwise 429.
 * Bursts are a FEATURE for Pulsely's clients (a portal app waking up fires five
 * requests at once), which is the book's criterion for token bucket over a
 * sliding window. Fixed windows are rejected: they allow 2x at the window seam
 * (labs/ch11/limiter-sim.ts shows all three).
 *
 *   key    = who pays: `user:<clinician>`, `partner:<org>`, or `ip:<client ip>` (anonymous)
 *   tier   = how big their budget is (anon < user < partner)
 *   budget = read or write: cheap reads must not spend what protects writes
 *   cost   = work, not requests: point read 1, list 2, search 5
 *
 * THIS STORE IS PER PROCESS. Behind a load balancer with N instances each one
 * keeps its own buckets, so the real limit is N x the configured one (measured
 * in labs/ch11/limiter-leak.ts). The fix is ONE shared atomic store: Redis + a
 * Lua script implementing the same BucketStore interface, Ch 21.
 */

export type Tier = 'anon' | 'user' | 'partner';
export type Budget = 'read' | 'write';

export interface BucketPolicy {
  /** Burst size: the most tokens a client can hold. */
  capacity: number;
  /** Sustained rate: tokens added per second. */
  refillPerSec: number;
}
export type RatePolicy = Record<Tier, Record<Budget, BucketPolicy>>;

/**
 * Pulsely's tiers. Sized for humans and integrations, not load tests:
 * a clinician scrolling a timeline is ~2-5 req/s; a partner's sync job is the
 * book's "contracted key" that may legitimately do more.
 */
export const DEFAULT_RATE_POLICY: RatePolicy = {
  anon: { read: { capacity: 20, refillPerSec: 2 }, write: { capacity: 5, refillPerSec: 0.2 } },
  user: { read: { capacity: 120, refillPerSec: 20 }, write: { capacity: 30, refillPerSec: 2 } },
  partner: { read: { capacity: 600, refillPerSec: 100 }, write: { capacity: 120, refillPerSec: 20 } },
};

export interface Decision {
  allowed: boolean;
  /** RateLimit-Limit: the bucket's capacity. */
  limit: number;
  /** RateLimit-Remaining: whole tokens left after this request. */
  remaining: number;
  /** RateLimit-Reset: seconds until the bucket is full again (delta-seconds, IETF draft). */
  resetSec: number;
  /** Retry-After when denied: seconds until `cost` tokens will exist. */
  retryAfterSec: number;
}

/** Where buckets live. Must refill + check + take ATOMICALLY (no interleaving between them). */
export interface BucketStore {
  /** May throw when the store is unavailable: the caller applies the route's fail-open/closed policy. */
  take(key: string, cost: number, policy: BucketPolicy, nowMs: number): Decision;
}

/**
 * In one Node process `take` is atomic for free: it is synchronous, so no other
 * request can run between the refill, the check and the decrement (Ch 9's
 * run-to-completion). Bounded: at most `maxKeys` buckets (LRU), so a flood of
 * distinct IPs cannot grow it without limit. An evicted bucket comes back FULL,
 * which errs toward allowing: the price of the bound.
 */
export class InProcessBuckets implements BucketStore {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly maxKeys = 10_000) {}

  take(key: string, cost: number, policy: BucketPolicy, nowMs: number): Decision {
    const b = this.buckets.get(key) ?? { tokens: policy.capacity, at: nowMs };
    // refill in proportion to elapsed time, capped at capacity (a clock that ran
    // backwards refills nothing: we use a monotonic clock anyway)
    b.tokens = Math.min(policy.capacity, b.tokens + (Math.max(0, nowMs - b.at) / 1000) * policy.refillPerSec);
    b.at = nowMs;
    const allowed = b.tokens >= cost;
    if (allowed) b.tokens -= cost;
    this.buckets.delete(key); // re-insert = most recently used
    this.buckets.set(key, b);
    if (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (!oldest.done) this.buckets.delete(oldest.value);
    }
    return {
      allowed,
      limit: policy.capacity,
      remaining: Math.floor(b.tokens),
      resetSec: Math.ceil((policy.capacity - b.tokens) / policy.refillPerSec),
      retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((cost - b.tokens) / policy.refillPerSec)),
    };
  }

  size(): number {
    return this.buckets.size;
  }
}

export interface LimitRequest {
  tier: Tier;
  key: string;
  budget: Budget;
  cost: number;
}

export interface RateLimitStats {
  allowed: number;
  limited: number;
  storeErrors: number;
  /** 429s per key: a climbing line on a normally quiet key is an early abuse signal (book §5). Top 10. */
  topLimitedKeys: Array<{ key: string; limited: number }>;
}

export class RateLimiter {
  private allowed = 0;
  private limited = 0;
  private storeErrors = 0;
  private readonly limitedByKey = new Map<string, number>();

  constructor(
    private readonly store: BucketStore,
    private readonly policy: RatePolicy = DEFAULT_RATE_POLICY,
    private readonly now: () => number = () => performance.now(), // monotonic: wall-clock jumps must not mint tokens
  ) {}

  /** Throws whatever the store throws (counted); the caller decides open vs closed. */
  check(r: LimitRequest): Decision {
    let d: Decision;
    try {
      // one bucket per (key, budget): reads and writes are separate allowances
      d = this.store.take(`${r.key}|${r.budget}`, r.cost, this.policy[r.tier][r.budget], this.now());
    } catch (err) {
      this.storeErrors++;
      throw err;
    }
    if (d.allowed) this.allowed++;
    else {
      this.limited++;
      this.limitedByKey.set(r.key, (this.limitedByKey.get(r.key) ?? 0) + 1);
      if (this.limitedByKey.size > 1000) this.limitedByKey.delete(this.limitedByKey.keys().next().value ?? '');
    }
    return d;
  }

  stats(): RateLimitStats {
    const top = [...this.limitedByKey].sort((a, b) => b[1] - a[1]).slice(0, 10);
    return { allowed: this.allowed, limited: this.limited, storeErrors: this.storeErrors, topLimitedKeys: top.map(([key, limited]) => ({ key, limited })) };
  }
}

/** Sent on EVERY rate-limited response, not only 429: well-behaved clients self-throttle before the wall. */
export function rateLimitHeaders(d: Decision): Record<string, string> {
  return { 'RateLimit-Limit': String(d.limit), 'RateLimit-Remaining': String(d.remaining), 'RateLimit-Reset': String(d.resetSec) };
}
