/**
 * Ch 12 Ex 4 under abuse: an honest-but-unreliable clearinghouse and an attacker.
 *
 *   npx tsx labs/ch12/webhook-drill.ts [--claims 20] [--loss 0.3] [--seed 7]
 *
 * SENDER: for each claim, `accepted` then `paid` (or `denied`). A fraction of acks
 * is LOST on the way back, so the sender retries the same event (same event_id,
 * same bytes, a FRESH signature timestamp), at least once. Some claims also get a
 * late distinct `accepted` event after the payment, and some old events are
 * redelivered out of order.
 * ATTACKER: replays every message it captured; replays a capture 6 minutes old;
 * tampers with a captured message; forges with a guessed secret.
 * PASS = every claim ends in its true state, each paid claim posted EXACTLY once.
 * Secrets are random per run; nothing here is real.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { createClinicalStore } from '../../src/v1/clinical-store.js';
import type { ClaimId } from '../../src/v1/domain/ids.js';
import { ClaimWebhookInbox, signatureHeader } from '../../src/v1/webhooks.js';
import { startLabV1 } from './harness.js';

const { values } = parseArgs({ options: { claims: { type: 'string', default: '20' }, loss: { type: 'string', default: '0.3' }, seed: { type: 'string', default: '7' } } });
const N = Number(values.claims);
const LOSS = Number(values.loss);
let seed = Number(values.seed);
const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31); // deterministic LCG
const SECRET = randomBytes(32).toString('hex');

const clinical = createClinicalStore();
const inbox = new ClaimWebhookInbox(clinical, { postingLatencyMs: 10 });
const v1 = await startLabV1({ clinical, webhooks: { clearinghouse: { current: SECRET }, inbox } });
const cookie = 'pulsely_session=sess-reyes';
const nowSec = () => Math.floor(Date.now() / 1000);

// the claims to reconcile, created through the API
const claims: Array<{ id: ClaimId; truth: 'paid' | 'denied'; amount: number }> = [];
for (let i = 0; i < N; i++) {
  const created = await fetch(`${v1.base}/v1/encounters`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ patientId: 'p-1001', reason: `Visit ${i}`, durationMinutes: 15, scheduledFor: '2026-12-01T09:00:00Z' }) });
  const enc = await created.json();
  // Ch 14: signed-before-billed
  await fetch(`${v1.base}/v1/encounters/${enc.id}/signature`, { method: 'POST', headers: { cookie, 'if-match': created.headers.get('etag') ?? '' } });
  const claim = await (await fetch(`${v1.base}/v1/claims`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ encounterId: enc.id, cptCode: '99213', units: 1, chargeAmountCents: 15_000 }) })).json();
  claims.push({ id: claim.id, truth: rand() < 0.7 ? 'paid' : 'denied', amount: 9_000 + Math.floor(rand() * 5_000) });
}

type Wire = { raw: Buffer; header: string };
const captured: Wire[] = [];
const statusCount = new Map<string, number>();
const tally = (who: string, s: number) => statusCount.set(`${who} ${s}`, (statusCount.get(`${who} ${s}`) ?? 0) + 1);
const post = async (w: Wire, who: string) => {
  const res = await fetch(`${v1.base}/v1/webhooks/claims`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pulsely-signature': w.header }, body: new Uint8Array(w.raw) });
  await res.arrayBuffer();
  tally(who, res.status);
  return res.status;
};
let deliveries = 0;
let lostAcks = 0;
/** At-least-once delivery: resend the SAME event (fresh timestamp) until an ack actually arrives. */
async function send(body: Record<string, unknown>): Promise<Wire> {
  const raw = Buffer.from(JSON.stringify(body));
  for (;;) {
    const wire = { raw, header: signatureHeader(SECRET, nowSec(), raw) };
    captured.push(wire); // the attacker on the path sees everything
    deliveries++;
    const status = await post(wire, 'sender');
    if (status >= 200 && status < 300 && rand() >= LOSS) return wire;
    lostAcks++; // processed (or not), but the sender never heard back: it MUST retry
  }
}
const ev = (c: (typeof claims)[number], status: string) => ({
  event_id: `evt_${randomUUID()}`,
  event: 'claim.status_changed',
  claim_id: c.id,
  status,
  ...(status === 'paid' ? { paid_amount_cents: c.amount } : {}),
  occurred_at: new Date().toISOString(),
});

const accepted: Wire[] = [];
await Promise.all(
  claims.map(async (c, i) => {
    accepted.push(await send(ev(c, 'accepted')));
    await send(ev(c, c.truth));
    if (i % 4 === 0) await send(ev(c, 'accepted')); // a late, DISTINCT event after the decision: must change nothing
  }),
);
for (const w of accepted.slice(0, 5)) await post(w, 'sender (late redelivery)'); // old events redelivered out of order
await inbox.settled();

// the attacker
const [first, second] = claims;
if (!first || !second) throw new Error('--claims must be at least 2');
for (const w of captured) await post(w, 'attacker replay');
const staleRaw = Buffer.from(JSON.stringify(ev(first, 'paid')));
const stale = { raw: staleRaw, header: signatureHeader(SECRET, nowSec() - 360, staleRaw) }; // genuinely signed, captured 6 minutes ago
await post(stale, 'attacker 6-min-old capture');
for (const w of captured.slice(0, 10)) {
  const t = Buffer.from(w.raw);
  const i = t.indexOf('"status":"') + 10;
  t[i] = t[i] === 0x64 ? 0x70 : 0x64; // d ↔ p: flip one byte ("denied" → "penied", "paid" → "daid")
  await post({ raw: t, header: w.header }, 'attacker tamper');
}
const forged = Buffer.from(JSON.stringify(ev(second, 'paid')));
await post({ raw: forged, header: signatureHeader(randomBytes(32).toString('hex'), nowSec(), forged) }, 'attacker forged');
await inbox.settled();

// the books
let correct = 0;
let postings = 0;
let ledger = 0;
const expected = claims.filter((c) => c.truth === 'paid').reduce((a, c) => a + c.amount, 0);
for (const c of claims) {
  const now = clinical.getClaim(c.id);
  const r = clinical.listRemittances(c.id);
  postings += r.length;
  ledger += r.reduce((a, x) => a + x.amountCents, 0);
  if (now?.status === c.truth && r.length === (c.truth === 'paid' ? 1 : 0)) correct++;
}
console.log(`webhook drill · ${N} claims · ack loss ${LOSS * 100}% · seed ${values.seed} · node ${process.version}\n`);
console.log(`sender: ${deliveries} deliveries of ${claims.length * 2 + Math.ceil(N / 4)} events (${lostAcks} acks lost → retried)`);
for (const [k, v] of [...statusCount].sort()) console.log(`  ${k.padEnd(36)} ×${v}`);
console.log(`\nclaims in their true final state, posted exactly once: ${correct}/${N}`);
console.log(`remittances posted: ${postings} (paid claims: ${claims.filter((c) => c.truth === 'paid').length}) · ledger ${ledger} cents (expected ${expected})`);
console.log(`receiver: ${JSON.stringify(inbox.stats)}`);
console.log(correct === N && ledger === expected ? '\nPASS: exactly-once PROCESSING over at-least-once delivery, under replay, tamper and forgery' : '\nFAIL');
await v1.close();
