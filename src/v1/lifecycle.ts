/**
 * Graceful shutdown as a state machine (Ch 8 §4, ADR-008):
 *
 *   RUNNING ──SIGTERM/SIGINT──▶ DRAINING ──last in-flight done──▶ CLOSED → exit(0)
 *                                   └──── drain deadline fires ──▶ force-close → exit(1)
 *
 * Invariants (Ch 8 §3):
 *  1. Once draining, no NEW request is accepted: readiness flips first, then
 *     the listener closes, and responses during the drain say `Connection: close`.
 *  2. Every accepted request completes OR is bounded by the drain deadline.
 *  3. shutdown() is idempotent (orchestrators may send SIGTERM twice).
 *  4. The exit code tells clean (0) from forced (1).
 */
import type http from 'node:http';
import type { ServerResponse } from 'node:http';

export type LifecycleState = 'running' | 'draining' | 'closed';

/** Set on responses the drain deadline destroyed, so handlers can audit the true cause. */
const FORCE_KILLED = Symbol.for('pulsely.lifecycle.forceKilled');
export const wasForceKilled = (res: ServerResponse): boolean => (res as unknown as Record<symbol, unknown>)[FORCE_KILLED] === true;

export interface LifecycleOptions {
  server: http.Server;
  /** Serve normally (readiness already failing) for this long so the LB stops routing here. */
  readinessDelayMs: number;
  /** Hard deadline for in-flight work after the listener closes. */
  drainDeadlineMs: number;
  /**
   * After the deadline destroys responses, how long tracked handlers get to
   * finish their cleanup (the AUDIT write for a killed PHI export) before the
   * DB pool closes. Bounded, so it adds a known amount to the termination budget.
   */
  killGraceMs?: number;
  /** Resources to close after the last request (DB pool, worker pools…), in order. */
  closers: Array<{ name: string; close: () => Promise<unknown> }>;
  log: (line: string) => void;
  exit?: (code: number) => void;
}

export interface Lifecycle {
  state(): LifecycleState;
  isReady(): boolean;
  inFlight(): number;
  /**
   * Register a request's WHOLE handler, not just its response. A handler can
   * outlive its response (the export writes its audit row after the last byte),
   * and closing the DB pool under it would lose that row (found by the Ex 2 hammer).
   */
  track(work: Promise<unknown>): void;
  shutdown(signal: string): void;
}

export function createLifecycle(o: LifecycleOptions): Lifecycle {
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let state: LifecycleState = 'running';
  const inFlight = new Set<ServerResponse>();
  const pending = new Set<Promise<unknown>>();
  const killGraceMs = o.killGraceMs ?? 1000;
  let listenerClosing = false;
  let listenerClosed = false;
  let drainStartedAt = 0;
  let inFlightAtSignal = 0; // requests already running when the signal arrived
  let completedDuringDrain = 0; // every response that finished after the signal
  let finished = false;

  // prependListener: this must run BEFORE the app's handler. A handler that
  // answers synchronously (e.g. /readyz) has already sent its headers by the time
  // a later-registered listener runs, and setHeader() would then throw and crash
  // the process mid-drain (found by the Ex 2 hammer; regression-tested).
  o.server.prependListener('request', (_req, res: ServerResponse) => {
    inFlight.add(res);
    if (state !== 'running' && !res.headersSent) res.setHeader('Connection', 'close'); // invariant 1: don't invite more requests
    res.on('close', () => {
      inFlight.delete(res);
      if (state === 'draining') {
        completedDuringDrain++;
        // A request that was in flight when draining began kept its keep-alive
        // connection, which is now idle, and server.close() would wait on it forever.
        if (listenerClosing) o.server.closeIdleConnections();
      }
      maybeFinish();
    });
  });

  const closeResources = async () => {
    for (const r of o.closers) {
      try {
        await r.close();
      } catch (err) {
        o.log(`[shutdown] closing ${r.name} failed: ${(err as Error).message}`);
      }
    }
  };

  const maybeFinish = () => {
    if (state !== 'draining' || !listenerClosed || inFlight.size > 0 || pending.size > 0 || finished) return;
    finished = true;
    state = 'closed';
    void closeResources().then(() => {
      o.log(
        `[shutdown] drained ${completedDuringDrain} request(s) in ${Date.now() - drainStartedAt} ms (${inFlightAtSignal} in flight at the signal, ${Math.max(0, completedDuringDrain - inFlightAtSignal)} accepted during the readiness window); exit 0`,
      );
      exit(0);
    });
  };

  return {
    state: () => state,
    isReady: () => state === 'running',
    inFlight: () => inFlight.size,
    track(work) {
      pending.add(work);
      const done = () => {
        pending.delete(work);
        maybeFinish();
      };
      work.then(done, done);
    },
    shutdown(signal) {
      if (state !== 'running') return; // invariant 3: idempotent
      state = 'draining';
      drainStartedAt = Date.now();
      inFlightAtSignal = inFlight.size;
      o.log(`[shutdown] ${signal}: readiness → 503; serving ${o.readinessDelayMs} ms while the LB notices; ${inFlight.size} in flight`);

      setTimeout(() => {
        o.log(`[shutdown] closing the listener; waiting on ${inFlight.size} in-flight request(s), deadline ${o.drainDeadlineMs} ms`);
        listenerClosing = true;
        o.server.close(() => {
          listenerClosed = true;
          maybeFinish();
        });
        o.server.closeIdleConnections(); // keep-alive sockets with no request would hold close() open

        // invariant 2: the backstop. .unref() so this timer can't keep the process alive by itself.
        setTimeout(() => {
          if (finished) return;
          finished = true;
          const killed = inFlight.size;
          for (const res of inFlight) {
            (res as unknown as Record<symbol, unknown>)[FORCE_KILLED] = true;
            res.destroy();
          }
          // Let the killed handlers record what happened (audit) before the pool goes,
          // but only for killGraceMs. This timer is NOT unref'd: it is the exit path.
          const graceOver = new Promise<void>((r) => setTimeout(r, killGraceMs));
          void Promise.race([Promise.allSettled([...pending]), graceOver])
            .then(async () => {
              const left = pending.size;
              // pg's pool.end() waits for checked-out clients: a hung query would hang
              // the exit too. Bound it; the forced path must stay bounded (invariant 2).
              await Promise.race([closeResources(), new Promise((r) => setTimeout(r, killGraceMs))]);
              o.log(
                `[shutdown] drain deadline hit: force-killed ${killed} in-flight request(s)` +
                  `${left ? `; ${left} handler(s) still unfinished after the ${killGraceMs} ms kill grace (their audit may be lost)` : '; their cleanup/audit finished'}; exit 1`,
              );
              exit(1); // invariant 4: forced = non-zero
            });
        }, o.drainDeadlineMs).unref();
      }, o.readinessDelayMs);
    },
  };
}
