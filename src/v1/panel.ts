/**
 * The provider panel's risk stratification: a CPU-bound STUB (Ch 7 §5).
 *
 * Pure computation, no I/O, so it doesn't yield. Run on the main thread, it
 * blocks the ONE thread that runs every request's JavaScript: the /panel
 * incident from Ch 7 §1. The arithmetic is the book's own stub, made
 * deterministic so every offloading strategy must return the same score.
 *
 * IMPORTANT: `rankPanelSync` must stay SELF-CONTAINED (no imports, no closure
 * variables). The worker-thread and child-process offloads ship its source
 * text (`fn.toString()`) to another JS realm.
 */

/** Blocks the calling thread for the whole computation. */
export function rankPanelSync(iterations: number): number {
  let score = 0;
  for (let i = 0; i < iterations; i++) score += Math.sqrt(i % 7);
  return Math.round(score);
}

/**
 * Fix (a): CHUNKING. The same arithmetic in batches. After each batch,
 * `await setImmediate` hands the thread back to the loop, so I/O callbacks
 * (other requests, the health check) run between batches. Total CPU is
 * unchanged, but no single burst exceeds one batch.
 */
export async function rankPanelChunked(iterations: number, batch = 500_000): Promise<number> {
  let score = 0;
  for (let start = 0; start < iterations; start += batch) {
    const end = Math.min(iterations, start + batch);
    for (let i = start; i < end; i++) score += Math.sqrt(i % 7);
    if (end < iterations) await new Promise<void>((resolve) => setImmediate(resolve)); // yield: let the poll phase run
  }
  return Math.round(score);
}
