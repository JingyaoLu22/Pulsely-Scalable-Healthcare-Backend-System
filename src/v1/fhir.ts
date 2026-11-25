/**
 * POST /fhir/bundles/analyze?mode=main|clone|transfer (Ch 8 Ex 4: the offload
 * drill and the serialization-cost trap). An inbound synthetic FHIR bundle
 * (tens of MB) is parsed and scanned for critical potassium results.
 *
 *   main     : parse + analyze on the event loop             → blocks every request
 *   clone    : parse on the loop, then postMessage the parsed → the TRAP: building and
 *              OBJECT GRAPH to a worker (structured clone)       cloning a huge graph runs
 *                                                                 on the loop too, so it's slower
 *   transfer : MOVE the raw body's ArrayBuffer to the worker  → zero-copy; parse and
 *              (transferList), parse + analyze there             analyze off the loop
 */
import type { CpuPool } from './piscina-pool.js';
import { analyzeBundle } from './tasks.js';

export const FHIR_MODES = ['main', 'clone', 'transfer'] as const;
export type FhirMode = (typeof FHIR_MODES)[number];

export async function analyzeFhirBundle(body: Buffer, mode: FhirMode, pool: CpuPool): Promise<ReturnType<typeof analyzeBundle>> {
  switch (mode) {
    case 'main':
      return analyzeBundle(body);
    case 'clone': {
      const parsed: unknown = JSON.parse(body.toString('utf8')); // on the loop
      return pool.run('analyzeBundle', parsed); // structured clone of the whole graph, synchronously, on the loop
    }
    case 'transfer':
      return pool.runTransfer('analyzeBundle', exactArrayBuffer(body));
  }
}

/** A transferable ArrayBuffer holding exactly `buf` (copy only if `buf` is a view into a larger/shared slab). */
function exactArrayBuffer(buf: Buffer): ArrayBuffer {
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength && buf.buffer instanceof ArrayBuffer) return buf.buffer;
  return new Uint8Array(buf).buffer; // one copy of exactly the view's bytes, into a fresh (unshared) ArrayBuffer
}
