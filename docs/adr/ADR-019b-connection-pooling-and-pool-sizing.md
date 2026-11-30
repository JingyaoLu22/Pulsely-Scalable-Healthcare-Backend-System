# ADR-019b: Connection pooling and pool sizing

- **Status:** Accepted (Ch 19)
- **Date:** 2026-11-30
- **Implemented in:**
  - `infrastructure/lab/compose.yaml` and `infrastructure/lab/pgbouncer/pgbouncer.ini` (PgBouncer 1.25.2, transaction mode);
  - `src/db/pool.ts` (`pooler: 'pgbouncer'`);
  - `src/v1/env.ts` (`PULSELY_DB_POOLER`, its schema rule);
  - `src/v1/bootstrap.ts` (one application pool for every port).
- **Evidence:** `docs/chapters/evidence/chapter-19/pooling.txt`
- **Guarded by:** `tests/db/ch19-pooling.test.ts` (skipped without PgBouncer), plus the pool and env unit tests in `tests/db/ch19-postgres-ops.test.ts`

## Context

Every Postgres connection is a backend process. The API runs as several instances behind
the edge, and each has an in-process `pg.Pool`: per-instance pools **sum**. Measured on the
lab (8 CPUs, `max_connections` 100), 12 instances × a 20-connection pool (240 connections
wanted):

| | transactions/s | errors | p99 | server connections |
|---|---|---|---|---|
| straight at Postgres | 3,491 | **5,548 × `53300` too many clients** | 125.7 ms | 99 |
| through PgBouncer (transaction mode, 17) | 3,497 | **0** | 115.7 ms | **17** |
| straight at Postgres, 80 connections (under the limit) | 3,386 | 0 | 95.8 ms | 80 + 17 idle in PgBouncer |

17 busy server connections served what 80–99 did, within 3%: more processes on 8 cores
added no throughput. With PgBouncer the clients wait in its queue instead
(`cl_waiting` up to 223, p50 66.9 ms), and none are refused.

## Decision

1. **PgBouncer in transaction mode in front of Postgres for the application path.** The app
   pool is per instance; PgBouncer bounds the total across instances.
2. **Size from the box, not from the clients:**
   - **The formula.** `(cores × 2) + effective spindles` = (8 × 2) + 1 = 17, so `default_pool_size = 17`.
   - **Headroom.** `reserve_pool_size = 3` (after 2 s of waiting), and `max_db_connections = 20` as the hard cap.
   - **Clients are cheap.** `max_client_conn = 5000`.
   - **Room for everything else.** Postgres keeps `max_connections = 100` for migrations,
     admin, monitoring and the direct connections below.
3. **What the application may not do through the pooler,** because a server connection
   serves many clients between transactions:
   - **No startup options.** PgBouncer refuses them (measured: `unsupported startup parameter
     in options: statement_timeout`, and the same for `search_path`). The server-side guards
     (ADR-017: `idle_in_transaction_session_timeout = 5s`, `statement_timeout = 30s`) are set
     by PgBouncer's `connect_query` on every server connection instead.
   - **The schema is the login role's** (`search_path = "$user", public`). Postgres 16 doesn't
     report `search_path` to clients, so PgBouncer can't track a per-client one. The env
     refuses `PULSELY_DB_POOLER=pgbouncer` with a `PULSELY_DB_SCHEMA` other than the
     `DATABASE_URL` user.
   - **No session state:** no `SET` without `LOCAL`, no session advisory locks.
     - **Measured:** one client's `SET statement_timeout = '7ms'` cancelled the next client's
       query on the same server connection.
     - **What Pulsely uses instead:** transaction-scoped advisory locks (`pg_advisory_xact_lock`,
       Ch 17's seeding) and `SET LOCAL`.
   - **Named prepared statements only with PgBouncer's tracking** (`max_prepared_statements = 200`, PgBouncer ≥ 1.21).
     - **Measured with tracking off:** 75 of 500 executions failed (`prepared statement … already exists`).
     - **With tracking on:** 500/500.
     - **Pulsely's own code:** pg's parameterized queries use the unnamed statement anyway.
4. **Migrations, labs and tests connect DIRECTLY** (port 5433). The migration runner holds a
   session advisory lock and sets session `lock_timeout`, which transaction pooling would
   break. Labs and tests use per-test schemas through startup options.
5. **One application pool per instance for all data ports** (scheduling, encounters,
   patients), not one per port: pools sum inside an instance too.

## Alternatives considered

- **Raise `max_connections`.**
  - **Why not.** It treats the symptom. Each extra backend is a process competing for the
    same 8 cores, and the measured throughput was flat from 17 to 99 connections.
  - **What it costs.** Memory per backend (`work_mem` per sort/hash, per connection) grows with it.
- **In-app pools only, sized small.**
  - **Why not.** They can't see each other. N instances × the pool size is the real number,
    and it changes with every scale-out.
  - **Kept anyway.** In-app pools are not an alternative to PgBouncer: they reuse connections
    within an instance, and PgBouncer bounds the total. Both stay.
- **Session mode.** It keeps every Postgres feature but multiplexes nothing (one server
  connection per client for its whole session). It is reserved for a future path that
  genuinely needs session state, on a separate small pool.
- **Statement mode.** It breaks multi-statement transactions (booking, Ch 17), so it was rejected.

## Consequences

- **The full API path works through PgBouncer,** verified end to end:
  - encounter list, create, If-Match PUT, sign;
  - note search;
  - slot booking (a multi-statement transaction);
  - the Ch 8 export, streaming 20,000 rows through a cursor.
- **A second Postgres client must follow item 3's rules.** That includes a worker or a
  report: its `SET`s must be `SET LOCAL`.
- **PgBouncer is one more process to run and watch** (`SHOW POOLS`/`SHOW STATS`). `cl_waiting`
  and `maxwait` become saturation signals (Ch 34).
- **The lab userlist holds only the public Appendix A credentials** (`pulsely`/`devpassword`).
  A real deployment uses `auth_query` against a dedicated role, with secrets from the
  platform (Ch 31/36).

## Status

Accepted. Revisit:
- in Ch 29, for the pooler's own redundancy (one PgBouncer is a SPOF) and for read replicas;
- in Ch 30, to derive the sizing with Little's law;
- in Ch 34, for pool saturation metrics;
- in Ch 36, for PgBouncer in the deployment and the edge reaching the database.
