/**
 * GET /exports/encounters: a bounded-memory export (Ch 8 Ex 1).
 *
 *   Postgres ──cursor──▶ rows (objectMode) ──NDJSON──▶ bytes ──gzip──▶ res ──TCP──▶ client
 *
 * Memory is O(sum of highWaterMarks), not O(rows): when the client reads
 * slowly, res.write() returns false, gzip stops being read, the transform
 * stops, the cursor stops fetching, and Postgres stops sending. The slowness
 * travels all the way back to the database.
 *
 * Rules applied (Ch 8 §4/§5/§8):
 *  - a CURSOR (pg-query-stream), never db.query() (which buffers every row);
 *  - stream.pipeline(), never bare .pipe(): any error destroys every stage;
 *  - client disconnect destroys the cursor, and the connection is DISCARDED
 *    (not returned to the pool), since the server may still be mid-query;
 *  - a row cap and a time cap (bigger exports belong to an async job, Ch 26);
 *  - provider_id comes from the authenticated identity, never the query string;
 *  - every bulk PHI read is written to the audit table, whatever the outcome.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type pg from 'pg';
import QueryStream from 'pg-query-stream';
import { errorMessage, toError } from '../lib/errors.js';
import { currentContext } from './context.js';
import { wasForceKilled } from './lifecycle.js';

export interface ExportOptions {
  pool: pg.Pool;
  /** 0 = unlimited (lab only). */
  maxRows: number;
  timeCapMs: number;
  log: (line: string) => void;
}

const SQL = 'SELECT id, patient_id, encounter_date, status, note FROM lab.encounters WHERE provider_id = $1 ORDER BY id';

class RowCapExceeded extends Error {}

export async function streamEncounterExport(req: IncomingMessage, res: ServerResponse, providerId: string, o: ExportOptions): Promise<void> {
  const started = Date.now();
  const client = await o.pool.connect();
  let rows = 0;
  let outcome = 'complete';
  let discardConnection: Error | undefined;

  const cursor = client.query(new QueryStream(SQL, [providerId], { batchSize: 500, highWaterMark: 500 }));
  const toNdjson = new Transform({
    writableObjectMode: true, // in: row objects (highWaterMark counts ROWS); out: bytes
    transform(row, _enc, cb) {
      rows++;
      if (o.maxRows > 0 && rows > o.maxRows) return cb(new RowCapExceeded(`export exceeds ${o.maxRows} rows`));
      cb(null, JSON.stringify(row) + '\n');
    },
  });

  const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Content-Disposition', `attachment; filename="encounters.ndjson${gzip ? '.gz' : ''}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  if (gzip) res.setHeader('Content-Encoding', 'gzip');
  // A client that aborts (closed tab, lost signal) must not pin a cursor and a pooled connection.
  res.on('close', () => {
    if (!res.writableFinished) cursor.destroy();
  });

  try {
    const signal = AbortSignal.timeout(o.timeCapMs);
    // two explicit shapes instead of a spread stage array: pipeline()'s overloads
    // then type-check every stage (no @ts-expect-error, Ch 9 Ex 2)
    if (gzip) await pipeline(cursor, toNdjson, createGzip(), res, { signal });
    else await pipeline(cursor, toNdjson, res, { signal });
  } catch (err) {
    discardConnection = toError(err);
    outcome =
      err instanceof RowCapExceeded
        ? 'row-cap'
        : discardConnection.name === 'AbortError'
          ? 'time-cap'
          : wasForceKilled(res)
            ? 'shutdown-killed' // the drain deadline cut it (ADR-008), not the client
            : res.destroyed && !res.writableFinished
              ? 'client-aborted'
              : 'error';
    // Headers (200) are already sent: a streamed response cannot become a clean
    // error. The client sees a truncated body (Ch 8 §7: the partial-response trade-off).
    if (!res.destroyed) res.destroy(discardConnection);
  } finally {
    client.release(discardConnection); // an error DESTROYS the connection instead of reusing it mid-query
  }

  await audit(o, providerId, { action: 'export.encounters', rows, outcome, ms: Date.now() - started });
}

/** The NAIVE export (lab only): materialize every row, then one giant string. */
export async function naiveEncounterExport(res: ServerResponse, providerId: string, o: ExportOptions): Promise<void> {
  const { rows } = await o.pool.query(SQL, [providerId]); // ← every row as a JS object
  const body = rows.map((r) => JSON.stringify(r)).join('\n'); // ← plus a second copy, as one string
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.end(body);
  await audit(o, providerId, { action: 'export.encounters.naive', rows: rows.length, outcome: 'complete' });
}

async function audit(o: ExportOptions, providerId: string, detail: Record<string, unknown>): Promise<void> {
  const ctx = currentContext();
  try {
    await o.pool.query('INSERT INTO lab.audit_events (request_id, actor_id, action, detail) VALUES ($1, $2, $3, $4)', [
      ctx?.requestId ?? 'none',
      ctx?.actorId ?? providerId,
      detail.action,
      JSON.stringify({ providerId, ...detail }),
    ]);
  } catch (err) {
    // Not durable yet: a failed audit write is logged, not retried. Ch 34's outbox-backed audit stream fixes that.
    o.log(`[audit-error] ${errorMessage(err)}`);
  }
}
