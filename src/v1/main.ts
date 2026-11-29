/**
 * Pulsely v1 entry point (node:http; Ch 7–12). The process wiring is in bootstrap.ts.
 *
 *   npm run start:v1                      # 0.0.0.0:3100
 *   UV_THREADPOOL_SIZE=8 npm run start:v1 # must be set BEFORE start: read once by libuv
 *
 * The environment is PARSED at boot (src/v1/env.ts, Ch 9): every variable, its
 * default and its bounds live in EnvSchema. Any problem, including an unknown
 * PULSELY_* name, prints all problems and exits 78 (EX_CONFIG) before the
 * process takes traffic. The main knobs:
 *   PORT, HOST
 *   DATABASE_URL=postgres://...           enables /exports/encounters (lab Postgres: Appendix A, port 5433)
 *   PULSELY_PANEL_MODE=block|chunk|worker|process   default /panel strategy (default: worker = piscina)
 *   PULSELY_CPU_THREADS / PULSELY_CPU_QUEUE          piscina pool bounds (default 4 / 64)
 *   PULSELY_EXPORT_MAX_ROWS / _TIME_CAP_MS / _MAX_CONCURRENT   export caps (1,000,000 / 25,000 / 4)
 *   PULSELY_READINESS_DRAIN_DELAY_MS / PULSELY_DRAIN_DEADLINE_MS / PULSELY_KILL_GRACE_MS   ADR-008
 *   PULSELY_IDEMPOTENCY_TTL_MS / _MAX_KEYS / _SWEEP_MS   claim Idempotency-Key store (24 h / 1000 per caller / 5 min), ADR-010
 *   PULSELY_CLEARINGHOUSE_LATENCY_MS                  the stub clearinghouse's round trip (default 50)
 *   PULSELY_CURSOR_SECRET                             signs keyset cursors; ≥ 32 chars; SHARED by all instances (Ch 11)
 *   PULSELY_RATE_LIMIT=0                              lab switch: disable the per-principal token buckets (Ch 11)
 *   PULSELY_ORDERS_ADDR=127.0.0.1:50051               the orders service (gRPC, `npm run start:orders`) (Ch 12)
 *   PULSELY_REQUEST_BUDGET_MS=2000                    every request's deadline, propagated to gRPC calls (Ch 12)
 *   PULSELY_GRAPHQL_MODE=production|development       persisted operations only + no introspection, or free-form (Ch 12)
 *   PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET[_PREVIOUS]   HMAC secrets for POST /v1/webhooks/claims, ≥ 32 chars (Ch 12)
 *   PULSELY_LAB_ROUTES=1, PULSELY_LAB_LEAK=…, PULSELY_LAB_REASON_GATE=naive|bounded|safe   LAB ONLY
 * Signals: SIGTERM/SIGINT → graceful drain (ADR-008); SIGUSR2 → write a heap snapshot (contains PHI!).
 * Exit codes: 0 drained, 1 drain deadline hit (ADR-008), 78 invalid configuration.
 */
import { boot } from './bootstrap.js';

boot({ name: 'Pulsely v1 (node:http)' });
