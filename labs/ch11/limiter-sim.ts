/**
 * Ch 11 §4 / ADR-011 b: the three algorithms at the window SEAM, simulated with a
 * fake clock (deterministic, no I/O). Limit: 100 requests per 60 s.
 *
 *   fixed window          count per calendar minute, reset at :00
 *   sliding-window count  current + previous × (1 − elapsed fraction)
 *   token bucket          capacity 100, refill 100/60 per second (Pulsely's choice)
 *
 * The honest measure of "rate" is the MOST requests allowed in ANY 60 s span.
 *   npx tsx labs/ch11/limiter-sim.ts
 */
import { InProcessBuckets, RateLimiter } from '../../src/v1/rate-limit.js';

const LIMIT = 100;
const WINDOW = 60_000;

interface Limiter {
  name: string;
  allow(tMs: number): boolean;
}

function fixedWindow(): Limiter {
  let window = -1;
  let count = 0;
  return {
    name: 'fixed window',
    allow(t) {
      const w = Math.floor(t / WINDOW);
      if (w !== window) [window, count] = [w, 0];
      return count < LIMIT ? (count++, true) : false;
    },
  };
}

function slidingWindowCounter(): Limiter {
  let window = -1;
  let current = 0;
  let previous = 0;
  return {
    name: 'sliding-window counter',
    allow(t) {
      const w = Math.floor(t / WINDOW);
      if (w !== window) [previous, current, window] = [w === window + 1 ? current : 0, 0, w];
      const elapsed = (t % WINDOW) / WINDOW;
      const estimate = current + previous * (1 - elapsed); // remembers the share of last window still "inside" the last 60 s
      return estimate < LIMIT ? (current++, true) : false;
    },
  };
}

function tokenBucket(): Limiter {
  let now = 0;
  const rl = new RateLimiter(new InProcessBuckets(), { anon: { read: { capacity: LIMIT, refillPerSec: LIMIT / 60 }, write: { capacity: 1, refillPerSec: 1 } }, user: { read: { capacity: 1, refillPerSec: 1 }, write: { capacity: 1, refillPerSec: 1 } }, partner: { read: { capacity: 1, refillPerSec: 1 }, write: { capacity: 1, refillPerSec: 1 } } }, () => now);
  return {
    name: 'token bucket (Pulsely)',
    allow(t) {
      now = t;
      return rl.check({ tier: 'anon', key: 'k', budget: 'read', cost: 1 }).allowed;
    },
  };
}

/** Max allowed in any [t, t+60s) span: a two-pointer sweep over the allowed timestamps. */
function maxInAnyWindow(allowed: number[]): number {
  let best = 0;
  for (let i = 0, j = 0; j < allowed.length; j++) {
    while ((allowed[j] ?? 0) - (allowed[i] ?? 0) >= WINDOW) i++;
    best = Math.max(best, j - i + 1);
  }
  return best;
}

function run(make: () => Limiter, arrivals: number[]) {
  const l = make();
  const allowed = arrivals.filter((t) => l.allow(t));
  return { name: l.name, allowed: allowed.length, maxPer60s: maxInAnyWindow(allowed) };
}

const seam = [...Array.from({ length: 100 }, (_, i) => 119_900 + i), ...Array.from({ length: 100 }, (_, i) => 120_000 + i)]; // 100 in the last 0.1 s of minute 1, 100 in the first 0.1 s of minute 2
const steady = Array.from({ length: 5 * 300 }, (_, i) => 60_000 + i * 200); // 5 req/s for 5 minutes (3x the limit)
const idleThenBurst = [...Array.from({ length: 150 }, (_, i) => 60_000 + i)]; // a quiet client fires 150 at once

console.log(`limit ${LIMIT} per 60 s · deterministic simulation (fake clock) · node ${process.version}\n`);
for (const [label, arrivals] of [
  ['A. seam burst: 100 at 01:59.9 + 100 at 02:00.0 (200 within 0.2 s)', seam],
  ['B. steady overload: 5 req/s for 5 min (1,500 requests, 3x the limit)', steady],
  ['C. a quiet client wakes up and fires 150 at once', idleThenBurst],
] as const) {
  console.log(label);
  for (const make of [fixedWindow, slidingWindowCounter, tokenBucket]) {
    const r = run(make, arrivals);
    console.log(`  ${r.name.padEnd(24)} allowed ${String(r.allowed).padStart(4)}   max in any 60 s: ${String(r.maxPer60s).padStart(4)}${r.maxPer60s > LIMIT ? `   ← ${(r.maxPer60s / LIMIT).toFixed(2)}x the limit` : ''}`);
  }
  console.log();
}
