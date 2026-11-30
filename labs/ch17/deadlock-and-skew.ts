/**
 * Ch 17 Ex 3 (deadlock) + Ex 4 (write skew), on Pulsely's schema.
 *
 *   npx tsx labs/ch17/deadlock-and-skew.ts        (needs the lab Postgres)
 *
 * Ex 3: T1 locks slot A then B, T2 locks B then A → 40P01 (Postgres detects the cycle
 *       after deadlock_timeout, 1 s by default, and kills one). Fix: lock in ascending id order.
 * Ex 4: "at least one provider on call". Mara and Nils both on call, both sign off at once:
 *       each reads count = 2, each turns ITSELF off. Different rows: no row lock collides.
 *       Repeatable Read lets both commit (0 on call); Serializable aborts one (40001) and the
 *       retry refuses; an explicit lock on the counted rows, or the invariant materialized
 *       as a CHECKed counter row, also hold it.
 */
import type pg from 'pg';
import { pgErrorOf } from '../../src/db/pool.js';
import { withRetry, withTransaction, type Isolation } from '../../src/db/tx.js';
import { withLabSchema, CH17_SCHEMA } from '../ch15/fixtures.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'committed',
    (e: unknown) => pgErrorOf(e)?.code ?? String(e),
  );

export async function deadlockDrill(db: pg.Pool) {
  await db.query("INSERT INTO appointment_slots (provider_id, starts_at, duration_minutes) VALUES ('c-okafor', '2026-12-01T09:00Z', 15), ('c-okafor', '2026-12-01T09:15Z', 15)");
  const [a, b] = (await db.query<{ id: string }>('SELECT id FROM appointment_slots ORDER BY id')).rows.map((r) => r.id);
  const lockBoth = (first: string | undefined, second: string | undefined) =>
    withTransaction(db, async (tx) => {
      await tx.query("UPDATE appointment_slots SET status = 'held' WHERE id = $1", [first]);
      await sleep(100); // the other transaction takes its first lock meanwhile
      await tx.query("UPDATE appointment_slots SET status = 'held' WHERE id = $1", [second]);
    });
  let t0 = performance.now();
  const opposite = await Promise.all([codeOf(lockBoth(a, b)), codeOf(lockBoth(b, a))]);
  const oppositeMs = Math.round(performance.now() - t0);
  const ordered = (x: string | undefined, y: string | undefined) => (BigInt(x ?? 0) < BigInt(y ?? 0) ? [x, y] : [y, x]); // the rule: ascending id
  t0 = performance.now();
  const consistent = await Promise.all([codeOf(lockBoth(...(ordered(a, b) as [string, string]))), codeOf(lockBoth(...(ordered(b, a) as [string, string])))]);
  const consistentMs = Math.round(performance.now() - t0);
  return { opposite, oppositeMs, consistent, consistentMs };
}

/** Each provider's sign-off. `guard` decides how the invariant is protected. */
type Guard = { isolation: Isolation; lockCounted: boolean };
async function signOff(db: pg.Pool, me: string, g: Guard): Promise<'signed off' | 'refused: would leave nobody on call'> {
  return withTransaction(
    db,
    async (tx) => {
      const counted = g.lockCounted
        ? await tx.query('SELECT id FROM providers WHERE on_call FOR UPDATE') // lock the very rows being counted
        : await tx.query('SELECT id FROM providers WHERE on_call');
      if ((counted.rowCount ?? 0) < 2) return 'refused: would leave nobody on call';
      await sleep(50); // the other sign-off reads the same count meanwhile
      await tx.query('UPDATE providers SET on_call = false WHERE id = $1', [me]);
      return 'signed off';
    },
    { isolation: g.isolation },
  );
}

export async function writeSkewDrill(db: pg.Pool) {
  await db.query("INSERT INTO providers (handle, npi, full_name, on_call) VALUES ('c-mara', '1000000011', 'Dr. Synthetic Mara', true), ('c-nils', '1000000012', 'Dr. Synthetic Nils', true)");
  const [mara, nils] = (await db.query<{ id: string }>("SELECT id FROM providers WHERE handle IN ('c-mara','c-nils') ORDER BY handle")).rows.map((r) => r.id);
  const reset = () => db.query("UPDATE providers SET on_call = true WHERE handle IN ('c-mara','c-nils')");
  const onCall = async () => Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM providers WHERE on_call')).rows[0]?.n);
  const results: Array<{ approach: string; outcomes: string[]; retries: number; onCall: number }> = [];

  const run = async (approach: string, g: Guard, retry: boolean) => {
    await reset();
    let retries = 0;
    const attempt = (me: string | undefined) => (retry ? withRetry(() => signOff(db, me ?? '', g), { onRetry: () => void retries++ }) : signOff(db, me ?? '', g));
    const outcomes = await Promise.all([mara, nils].map((p) => attempt(p).then(String, (e: unknown) => `aborted ${pgErrorOf(e)?.code ?? ''}`)));
    results.push({ approach, outcomes, retries, onCall: await onCall() });
  };
  await run('Read Committed', { isolation: 'read committed', lockCounted: false }, false);
  await run('Repeatable Read (snapshot)', { isolation: 'repeatable read', lockCounted: false }, false);
  await run('Serializable, no retry', { isolation: 'serializable', lockCounted: false }, false);
  await run('Serializable + bounded retry', { isolation: 'serializable', lockCounted: false }, true);
  await run('Read Committed + FOR UPDATE on the counted rows', { isolation: 'read committed', lockCounted: true }, false);

  // the invariant MATERIALIZED: a counter row the engine checks, kept by a trigger (its owner)
  await reset();
  await db.query(`CREATE TABLE duty_roster (id INT PRIMARY KEY CHECK (id = 1), on_call_count INT NOT NULL CHECK (on_call_count >= 1));
    INSERT INTO duty_roster SELECT 1, count(*) FROM providers WHERE on_call;
    CREATE FUNCTION duty_roster_sync() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE duty_roster SET on_call_count = on_call_count + (CASE WHEN NEW.on_call THEN 1 ELSE 0 END) - (CASE WHEN OLD.on_call THEN 1 ELSE 0 END);
      RETURN NULL;
    END $$;
    CREATE TRIGGER duty_roster_sync_trg AFTER UPDATE OF on_call ON providers FOR EACH ROW EXECUTE FUNCTION duty_roster_sync();`);
  const outcomes = await Promise.all(
    [mara, nils].map((p) =>
      signOff(db, p ?? '', { isolation: 'read committed', lockCounted: false }).then(String, (e: unknown) => `aborted ${pgErrorOf(e)?.code ?? ''} ${pgErrorOf(e)?.constraint ?? ''}`.trim()),
    ),
  );
  results.push({ approach: 'Read Committed + materialized counter (CHECK ≥ 1)', outcomes, retries: 0, onCall: await onCall() });
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await withLabSchema('ch17_dl_skew', async (db) => ({ dl: await deadlockDrill(db), skew: await writeSkewDrill(db) }), { max: 6, upTo: CH17_SCHEMA });
  console.log('Ch 17 Ex 3: two transactions lock two slots\n');
  console.log(`  opposite order (A→B vs B→A):  ${r.dl.opposite.join(' / ')}   (${r.dl.oppositeMs} ms: deadlock_timeout, then a victim)`);
  console.log(`  consistent order (lower id first, both): ${r.dl.consistent.join(' / ')}   (${r.dl.consistentMs} ms: the second simply waits)`);
  console.log('\nCh 17 Ex 4: Mara and Nils (both on call) sign off at the same moment; the rule: at least one stays on call\n');
  for (const x of r.skew) console.log(`  ${x.approach.padEnd(50)} ${x.outcomes.join(' / ').padEnd(78)} retries ${x.retries}  →  on call: ${x.onCall} ${x.onCall >= 1 ? '✓' : '✗ INVARIANT BROKEN'}`);
}
