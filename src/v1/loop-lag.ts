/**
 * Event-loop delay ("loop lag"), Ch 7 §5: the earliest saturation signal Node
 * gives you. It leads CPU% (which averages one pinned core away on a
 * multi-core box) and user-facing latency.
 *
 * `monitorEventLoopDelay` samples inside the runtime at `resolution` ms and
 * records how LATE each sample fired. Values are nanoseconds.
 *
 * GOTCHA (measured in Ch 7): the histogram records the full INTERVAL between
 * samples, so an idle loop sampled every 10 ms reports ~10–12 ms, not ~0.
 * (min ≈ resolution on macOS and Linux, Node 26.) We subtract the resolution
 * to report true lateness. Code that prints `h.mean / 1e6` overstates lag by
 * the resolution.
 *
 * Window semantics: `snapshot({ reset: true })` reports lag since the previous
 * reset, so each /metrics scrape describes the interval since the last scrape
 * (good for charts and alerts on "the last N seconds").
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';

export interface LoopLag {
  meanMs: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  samples: number;
}

export interface LoopLagMonitor {
  snapshot(opts?: { reset?: boolean }): LoopLag;
  stop(): void;
}

export function createLoopLagMonitor(resolutionMs = 10): LoopLagMonitor {
  const h = monitorEventLoopDelay({ resolution: resolutionMs });
  h.enable();
  const resolutionNs = resolutionMs * 1e6;
  // lateness beyond the sampling interval, in ms
  const ms = (ns: number) => Math.round((Math.max(0, ns - resolutionNs) / 1e6) * 100) / 100;
  return {
    snapshot({ reset = false } = {}) {
      const empty = h.count === 0;
      const lag: LoopLag = {
        meanMs: empty ? 0 : ms(h.mean),
        p50Ms: empty ? 0 : ms(h.percentile(50)),
        p99Ms: empty ? 0 : ms(h.percentile(99)),
        maxMs: empty ? 0 : ms(h.max),
        samples: h.count,
      };
      if (reset) h.reset();
      return lag;
    },
    stop: () => h.disable(),
  };
}
