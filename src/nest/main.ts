/**
 * Pulsely's NestJS service entry point (Ch 14).
 *
 *   npm run start:nest                     # 0.0.0.0:3100, same environment as start:v1 / start:express
 *   NODE_ENV=production npm run start:nest # refuses to boot without the production secrets (exit 78)
 *
 * The container builds the graph (ConfigModule → CoreModule → feature modules);
 * this file only does what a container can't: bind the listener, run the ADR-008
 * drain on SIGTERM, and let `app.close()` run the shutdown hooks (closers) after it.
 */
import 'reflect-metadata';
import { errorMessage } from '../lib/errors.js';
import { createLifecycle } from '../v1/lifecycle.js';
import { EnvError } from '../v1/env.js';
import { installSignals, listeningLine } from '../v1/bootstrap.js';
import { createV1Server } from '../v1/server.js';
import { AppModule } from './app.module.js';
import { createNestApp } from './create.js';
import type { RuntimeHandle } from './core.module.js';
import { RUNTIME } from './tokens.js';
import type { Runtime } from '../v1/bootstrap.js';

/** Unwrap the error Nest wraps a provider factory's throw in. */
const rootCause = (e: unknown): unknown => (e instanceof Error && e.cause !== undefined ? rootCause(e.cause) : e);

let built: Awaited<ReturnType<typeof createNestApp>>;
try {
  built = await createNestApp(AppModule.forRoot());
} catch (err) {
  const cause = rootCause(err);
  if (cause instanceof EnvError) {
    console.error(`[config] ${cause.message}`);
    process.exit(78); // EX_CONFIG: failed at boot, loudly, not on the first request that needed the value
  }
  console.error(`[boot] ${errorMessage(err)}`);
  process.exit(1);
}
const { app, listener } = built;
const rt: RuntimeHandle = app.get(RUNTIME);
if (!rt.config || !rt.attachLifecycle) throw new Error('CoreModule.forRoot() must provide the full runtime');
const runtime: Runtime = { ...rt, config: rt.config, attachLifecycle: rt.attachLifecycle, hasDb: Boolean(rt.options.db) };
const c = runtime.config;
const server = createV1Server(rt.options, listener);
const lifecycle = createLifecycle({
  server,
  readinessDelayMs: c.PULSELY_READINESS_DRAIN_DELAY_MS,
  drainDeadlineMs: c.PULSELY_DRAIN_DEADLINE_MS,
  killGraceMs: c.PULSELY_KILL_GRACE_MS,
  // after the HTTP drain, the CONTAINER closes what it built (RuntimeResources.onApplicationShutdown)
  closers: [{ name: 'nest container (runtime resources)', close: () => app.close() }],
  log: rt.always,
});
runtime.attachLifecycle(lifecycle);
installSignals(lifecycle, runtime);
server.listen(c.PORT, c.HOST, () => rt.always(listeningLine('Pulsely (NestJS)', runtime, server)));
