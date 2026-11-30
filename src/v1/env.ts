/**
 * process.env is a boundary too (Ch 9 §5/§8): every value is `string | undefined`,
 * the type system admitting it has no idea what is there. v1 parses the whole
 * environment ONCE, at boot, into a typed Config, and refuses to start on any
 * problem (listing them all) instead of discovering a bad value on the first
 * request that needs it.
 *
 * Unknown PULSELY_* variables are an error too: a typo like
 * PULSELY_DRAIN_DEADLNE_MS would otherwise be silently ignored, and the operator
 * would believe a policy (ADR-008) is in force when it is not.
 */
import { z } from 'zod';
import { REASON_GATES } from './contracts/encounters.js';

const int = (fallback: number) =>
  z
    .string()
    .regex(/^\d{1,15}$/, 'must be a non-negative integer')
    .transform(Number)
    .default(fallback);
const flag = z.enum(['0', '1']).default('0').transform((v) => v === '1');

export const PANEL_MODES = ['block', 'chunk', 'worker', 'process'] as const;
export type PanelMode = (typeof PANEL_MODES)[number];
export const LEAK_MODES = ['none', 'unbounded-map', 'buffer'] as const;
export type LeakMode = (typeof LEAK_MODES)[number];

export const EnvSchema = z.object({
  PORT: int(3100).pipe(z.number().max(65535)),
  HOST: z.string().min(1).default('0.0.0.0'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// URL' }).optional(),
  PULSELY_PANEL_MODE: z.enum(PANEL_MODES).default('worker'),
  PULSELY_PANEL_ITERATIONS: int(300_000_000),
  PULSELY_CPU_THREADS: int(4).pipe(z.number().min(1)),
  PULSELY_CPU_QUEUE: int(64),
  PULSELY_PANEL_POOL_SIZE: int(4).pipe(z.number().min(1)),
  PULSELY_DB_POOL_MAX: int(10).pipe(z.number().min(1)),
  PULSELY_EXPORT_MAX_ROWS: int(1_000_000),
  PULSELY_EXPORT_TIME_CAP_MS: int(25_000).pipe(z.number().min(1)),
  PULSELY_EXPORT_MAX_CONCURRENT: int(4).pipe(z.number().min(1)),
  PULSELY_FHIR_MAX_BODY_BYTES: int(64 * 1024 * 1024),
  PULSELY_MAX_BODY_BYTES: int(1024 * 1024),
  PULSELY_READINESS_DRAIN_DELAY_MS: int(0),
  PULSELY_DRAIN_DEADLINE_MS: int(30_000).pipe(z.number().min(1)),
  PULSELY_KILL_GRACE_MS: int(1_000),
  PULSELY_CHART_CACHE_ENTRIES: int(1000).pipe(z.number().min(1)),
  PULSELY_CHARTS_DIR: z.string().min(1).optional(),
  PULSELY_PBKDF2_ITERATIONS: int(200_000).pipe(z.number().min(1)),
  PULSELY_HEADERS_TIMEOUT_MS: int(10_000),
  PULSELY_REQUEST_TIMEOUT_MS: int(30_000),
  PULSELY_KEEPALIVE_TIMEOUT_MS: int(5_000),
  PULSELY_MAX_HEADER_BYTES: int(16 * 1024),
  PULSELY_TRUSTED_PROXIES: z
    .string()
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  PULSELY_QUIET: flag,
  PULSELY_LAB_ROUTES: flag,
  PULSELY_LAB_LEAK: z.enum(LEAK_MODES).default('none'),
  PULSELY_LAB_REASON_GATE: z.enum(REASON_GATES).default('safe'),
  PULSELY_HEAP_DIR: z.string().min(1).optional(),
  // Ch 10 (ADR-010 §c): how long a claim's Idempotency-Key is remembered. The book's
  // "24-48 h is typical": bounded to [1 min, 48 h] so a typo can't make it forever.
  PULSELY_IDEMPOTENCY_TTL_MS: int(24 * 60 * 60 * 1000).pipe(z.number().min(60_000).max(48 * 60 * 60 * 1000)),
  PULSELY_IDEMPOTENCY_MAX_KEYS: int(1000).pipe(z.number().min(1)),
  PULSELY_IDEMPOTENCY_SWEEP_MS: int(5 * 60 * 1000).pipe(z.number().min(1000)),
  PULSELY_CLEARINGHOUSE_LATENCY_MS: int(50),
  // Ch 11: signs keyset cursors. Shared by every instance behind one load balancer
  // (a cursor minted by one must verify on another). Never committed; absent → a
  // random per-process secret, with a warning at boot.
  PULSELY_CURSOR_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
  // Ch 11: 0 disables rate limiting (a lab switch, e.g. for Ch 4-style load tests). Default on.
  PULSELY_RATE_LIMIT: z.enum(['0', '1']).default('1').transform((v) => v === '1'),
  // Ch 12: the orders service (gRPC), e.g. 127.0.0.1:50051. Absent: the worklist reports lab orders unavailable.
  PULSELY_ORDERS_ADDR: z.string().regex(/^[\w.-]+:\d{1,5}$/, 'must be host:port').optional(),
  // Ch 12: every request's absolute deadline = arrival + this; downstream calls get what is left.
  PULSELY_REQUEST_BUDGET_MS: int(2_000).pipe(z.number().min(50).max(60_000)),
  // Ch 12: production = registered (persisted) GraphQL operations only, no introspection.
  PULSELY_GRAPHQL_MODE: z.enum(['production', 'development']).default('production'),
  PULSELY_LAB_GRAPHQL_LOADERS: z.enum(['request', 'none', 'singleton']).default('request'),
  // Ch 12: the clearinghouse webhook's HMAC secrets (never committed). Absent: the route answers 503.
  PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
  PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET_PREVIOUS: z.string().min(32, 'must be at least 32 characters').optional(),
  // Ch 12: seed the synthetic rounding worklist (encounters that review lab orders). Default on.
  PULSELY_SEED_WORKLIST: z.enum(['0', '1']).default('1').transform((v) => v === '1'),
  // Ch 13: serve TLS on the internal hop (ADR-006 re-encrypts edge → app). Both or neither.
  PULSELY_TLS_CERT_FILE: z.string().min(1).optional(),
  PULSELY_TLS_KEY_FILE: z.string().min(1).optional(),
  // Ch 13: browser origins the CORS link allows (comma-separated, exact match). The
  // Express service only; the node:http service sends no CORS headers at all.
  PULSELY_CORS_ORIGINS: z
    .string()
    .default('https://app.pulsely.example')
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url({ protocol: /^https?$/ }).refine((u) => URL.canParse(u) && new URL(u).origin === u, 'must be a bare origin (scheme://host[:port])'))),
  UV_THREADPOOL_SIZE: int(4).pipe(z.number().min(1).max(1024)),
  // Ch 17: where slots and bookings live. postgres = the scheduling port on the `pulsely` schema
  // (needs DATABASE_URL and `npm run db:migrate`); memory = this process only (wrong across instances).
  PULSELY_SCHEDULING_STORE: z.enum(['memory', 'postgres']).default('memory'),
  PULSELY_DB_SCHEMA: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/, 'lowercase letters, digits, underscores').default('pulsely'),
  // Ch 19: where encounters live and where v1 reads patients (one switch: encounters reference patients).
  PULSELY_CLINICAL_STORE: z.enum(['memory', 'postgres']).default('memory'),
  // Ch 19 (ADR-019b): DATABASE_URL points at PgBouncer (transaction mode) rather than Postgres itself.
  PULSELY_DB_POOLER: z.enum(['none', 'pgbouncer']).default('none'),
  // Ch 14: production turns "warn at boot" into "refuse to boot" (see the superRefine below).
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
})
  .refine((e) => Boolean(e.PULSELY_TLS_CERT_FILE) === Boolean(e.PULSELY_TLS_KEY_FILE), {
    path: ['PULSELY_TLS_CERT_FILE'],
    message: 'set PULSELY_TLS_CERT_FILE and PULSELY_TLS_KEY_FILE together (or neither)',
  })
  // Ch 14 Ex 4 (fail at boot, not under load): in production, what development only WARNS
  // about is fatal. Each of these would otherwise surface later, on one route, as a 4xx/5xx.
  .refine((e) => e.PULSELY_SCHEDULING_STORE !== 'postgres' || Boolean(e.DATABASE_URL), {
    path: ['PULSELY_SCHEDULING_STORE'],
    message: 'postgres needs DATABASE_URL',
  })
  .refine((e) => e.PULSELY_CLINICAL_STORE !== 'postgres' || Boolean(e.DATABASE_URL), {
    path: ['PULSELY_CLINICAL_STORE'],
    message: 'postgres needs DATABASE_URL',
  })
  // through PgBouncer the schema can't be chosen per client: it is the role's "$user" schema
  .refine((e) => e.PULSELY_DB_POOLER !== 'pgbouncer' || !e.DATABASE_URL || !URL.canParse(e.DATABASE_URL) || decodeURIComponent(new URL(e.DATABASE_URL).username) === e.PULSELY_DB_SCHEMA, {
    path: ['PULSELY_DB_POOLER'],
    message: 'through PgBouncer, PULSELY_DB_SCHEMA must equal the DATABASE_URL user (search_path is "$user"; startup options are refused)',
  })
  .superRefine((e, ctx) => {
    if (e.NODE_ENV !== 'production') return;
    const fail = (key: string, why: string) => ctx.addIssue({ code: 'custom', path: [key], message: `${why} (NODE_ENV=production)` });
    if (!e.PULSELY_CURSOR_SECRET) fail('PULSELY_CURSOR_SECRET', 'required: a per-process secret makes every instance reject the others\' cursors');
    if (!e.PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET) fail('PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET', 'required: without it the claim webhook answers 503 to the payer');
    if (!e.PULSELY_RATE_LIMIT) fail('PULSELY_RATE_LIMIT', 'must be 1: rate limiting cannot be switched off');
    if (e.PULSELY_GRAPHQL_MODE !== 'production') fail('PULSELY_GRAPHQL_MODE', 'must be production: free-form queries and introspection are refused');
    if (e.PULSELY_LAB_ROUTES) fail('PULSELY_LAB_ROUTES', 'lab routes are never served');
    if (e.PULSELY_LAB_LEAK !== 'none') fail('PULSELY_LAB_LEAK', 'must be none');
    if (e.PULSELY_LAB_REASON_GATE !== 'safe') fail('PULSELY_LAB_REASON_GATE', 'must be safe');
    if (e.PULSELY_LAB_GRAPHQL_LOADERS !== 'request') fail('PULSELY_LAB_GRAPHQL_LOADERS', 'must be request');
  });
export type Config = z.output<typeof EnvSchema>;

export class EnvError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid environment:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

export function parseEnv(env: NodeJS.ProcessEnv): Config {
  // An empty value means "not set" (VAR= in a shell or compose file).
  const present = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const known = new Set(Object.keys(EnvSchema.shape));
  const problems = Object.keys(present)
    .filter((k) => k.startsWith('PULSELY_') && !known.has(k))
    .map((k) => `${k}: unknown PULSELY_ variable (typo?)`);
  const r = EnvSchema.safeParse(present);
  if (!r.success) problems.push(...r.error.issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`));
  if (problems.length || !r.success) throw new EnvError(problems);
  return r.data;
}
