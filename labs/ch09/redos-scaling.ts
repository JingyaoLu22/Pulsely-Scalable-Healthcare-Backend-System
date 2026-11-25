/**
 * Ch 9 Ex 4 (calibration): how the NAIVE reason regex's cost grows with the
 * length of a near-miss payload ("aaaa…a!"), vs the SAFE one. Synchronous, on
 * this thread, exactly as it would run on the event loop.
 *   npx tsx labs/ch09/redos-scaling.ts
 */
import { NAIVE_REASON, SAFE_REASON } from '../../src/v1/contracts/encounters.js';

console.log(`node ${process.version}`);
console.log('len   naive ms     safe ms');
for (const n of [16, 18, 20, 22, 24, 26, 28]) {
  const s = 'a'.repeat(n) + '!';
  let t = performance.now();
  NAIVE_REASON.test(s);
  const naive = performance.now() - t;
  t = performance.now();
  SAFE_REASON.test(s);
  const safe = performance.now() - t;
  console.log(`${String(n).padStart(3)} ${naive.toFixed(1).padStart(10)} ${safe.toFixed(3).padStart(11)}`);
  if (naive > 5000) break;
}
