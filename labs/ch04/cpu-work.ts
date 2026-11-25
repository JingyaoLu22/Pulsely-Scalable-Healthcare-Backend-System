/**
 * A deterministic CPU-bound workload: xorshift32, `iters` rounds.
 * The same arithmetic as BlockingHttpServer.cpuWork(), so the Node and Java
 * servers do provably identical work (the checksum in the response must match).
 */
export function cpuWork(iters: number): number {
  let x = 0x12345678 | 0;
  for (let i = 0; i < iters; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
  }
  return x >>> 0;
}
