/**
 * Ch 12 Ex 4 (increment B): the signed, replay-safe claim-status webhook.
 * The book's two required tests are the first two below: a REPLAYED captured
 * payload reconciles the claim EXACTLY ONCE; ONE tampered byte is a 401.
 * Secrets are generated per run (never committed).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { createClinicalStore, type ClinicalStore } from '../../src/v1/clinical-store.js';
import type { ClaimId } from '../../src/v1/domain/ids.js';
import { ClaimWebhookInbox, sign, signatureHeader, verifySignature } from '../../src/v1/webhooks.js';
import { ENCOUNTER, SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

const CURRENT = randomBytes(32).toString('hex');
const PREVIOUS = randomBytes(32).toString('hex');
const now = () => Math.floor(Date.now() / 1000);

let h: V1Harness;
let clinical: ClinicalStore;
let inbox: ClaimWebhookInbox;
beforeAll(async () => {
  clinical = createClinicalStore();
  inbox = new ClaimWebhookInbox(clinical, { postingLatencyMs: 150 });
  h = await startV1({ clinical, webhooks: { clearinghouse: { current: CURRENT, previous: PREVIOUS }, inbox } });
});
afterAll(() => h.close());

/** A real claim, created through the API (so the webhook has something to reconcile). */
async function newClaim(): Promise<ClaimId> {
  const enc = await (await fetch(`${h.base}/v1/encounters`, { method: 'POST', headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json' }, body: JSON.stringify(ENCOUNTER) })).json();
  const claim = await (
    await fetch(`${h.base}/v1/claims`, {
      method: 'POST',
      headers: { cookie: SESSIONS.reyes, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ encounterId: enc.id, cptCode: '99213', units: 1, chargeAmountCents: 12_500 }),
    })
  ).json();
  return claim.id;
}
const event = (claimId: string, status: 'accepted' | 'paid' | 'denied', extra: Record<string, unknown> = {}) => ({
  event_id: `evt_${randomUUID()}`,
  event: 'claim.status_changed',
  claim_id: claimId,
  status,
  ...(status === 'paid' ? { paid_amount_cents: 11_870 } : {}),
  occurred_at: new Date().toISOString(),
  ...extra,
});
/** What the clearinghouse puts on the wire: the exact bytes, and the header signed over them. */
function capture(body: unknown, o: { secret?: string; t?: number } = {}) {
  const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return { raw, header: signatureHeader(o.secret ?? CURRENT, o.t ?? now(), raw) };
}
const deliver = (raw: Buffer, header: string | undefined, contentType = 'application/json') =>
  fetch(`${h.base}/v1/webhooks/claims`, { method: 'POST', headers: { 'content-type': contentType, ...(header ? { 'x-pulsely-signature': header } : {}) }, body: new Uint8Array(raw) });
const claimNow = (id: ClaimId) => clinical.getClaim(id);

describe('the two required tests (Ex 4)', () => {
  it('a REPLAYED captured valid payload reconciles the claim EXACTLY ONCE', async () => {
    const id = await newClaim();
    const msg = capture(event(id, 'paid'));
    expect((await deliver(msg.raw, msg.header)).status).toBe(202);
    // an attacker (or the sender's retry) re-POSTs the identical bytes, again and again, concurrently
    const replays = await Promise.all(Array.from({ length: 10 }, () => deliver(msg.raw, msg.header)));
    expect(replays.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(await replays[0]?.json()).toMatchObject({ status: 'duplicate' });
    await inbox.settled();
    expect(claimNow(id)).toMatchObject({ status: 'paid', paidAmountCents: 11_870 });
    expect(clinical.listRemittances(id)).toHaveLength(1); // ONE posting, not eleven
  });

  it('ONE tampered byte → 401, and nothing changes', async () => {
    const id = await newClaim();
    const msg = capture(event(id, 'paid'));
    const tampered = Buffer.from(msg.raw);
    const at = tampered.indexOf('11870');
    tampered[at] = '9'.charCodeAt(0); // 11870 → 91870 cents: "pay me more"
    const res = await deliver(tampered, msg.header);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('X-Pulsely-Signature realm="claims-webhook"');
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    await inbox.settled();
    expect(claimNow(id)?.status).toBe('submitted');
    expect(clinical.listRemittances(id)).toHaveLength(0);
  });
});

describe('identity, integrity, freshness: checked in that order, before any parsing', () => {
  it('missing, malformed, forged (wrong secret) → 401; a forged event never reaches the ledger', async () => {
    const id = await newClaim();
    const msg = capture(event(id, 'paid'));
    expect((await deliver(msg.raw, undefined)).status).toBe(401);
    expect((await deliver(msg.raw, 'sha256=abc')).status).toBe(401);
    expect((await deliver(msg.raw, capture(event(id, 'paid'), { secret: randomBytes(32).toString('hex') }).header)).status).toBe(401);
    await inbox.settled();
    expect(claimNow(id)?.status).toBe('submitted');
  });

  it('freshness: a VALID signature over an old (or far-future) timestamp is refused (400): a captured message can’t be replayed later', async () => {
    const id = await newClaim();
    const old = capture(event(id, 'paid'), { t: now() - 301 });
    expect((await deliver(old.raw, old.header)).status).toBe(400);
    const future = capture(event(id, 'paid'), { t: now() + 301 });
    expect((await deliver(future.raw, future.header)).status).toBe(400);
    const edge = capture(event(id, 'accepted'), { t: now() - 290 }); // inside the window: fine
    expect((await deliver(edge.raw, edge.header)).status).toBe(202);
  });

  it('rotation: an event signed with the PREVIOUS secret is accepted during the overlap (and counted)', async () => {
    const id = await newClaim();
    const before = inbox.stats.rotationPreviousKeyUsed;
    const msg = capture(event(id, 'accepted'), { secret: PREVIOUS });
    expect((await deliver(msg.raw, msg.header)).status).toBe(202);
    expect(inbox.stats.rotationPreviousKeyUsed).toBe(before + 1);
  });

  it('the signature is over the RAW bytes: re-serialising the parsed JSON changes them (and would break verification)', () => {
    const raw = Buffer.from('{ "event_id": "evt_1", "status":"paid", "paid_amount_cents": 1.10e4 }');
    const reserialised = Buffer.from(JSON.stringify(JSON.parse(raw.toString('utf8'))));
    expect(reserialised.equals(raw)).toBe(false); // whitespace gone, 1.10e4 → 11000
    const t = now();
    const header = signatureHeader(CURRENT, t, raw);
    expect(verifySignature(header, raw, { current: CURRENT }, t).ok).toBe(true);
    expect(verifySignature(header, reserialised, { current: CURRENT }, t)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(sign(CURRENT, t, raw).length).toBe(32);
  });
});

describe('ack fast, process async, idempotently', () => {
  it('the 202 goes out BEFORE the remittance is posted (posting takes 150 ms here)', async () => {
    const id = await newClaim();
    const msg = capture(event(id, 'paid'));
    const t = performance.now();
    const res = await deliver(msg.raw, msg.header);
    const ackMs = performance.now() - t;
    expect(res.status).toBe(202);
    expect(ackMs).toBeLessThan(120);
    expect(claimNow(id)?.status).toBe('submitted'); // not yet: the worker hasn't run
    await inbox.settled();
    expect(claimNow(id)?.status).toBe('paid');
  });

  it('out of order and terminal: a late "accepted" after "paid", or "denied" after "paid", changes nothing', async () => {
    const id = await newClaim();
    for (const status of ['paid', 'accepted', 'denied'] as const) {
      const msg = capture(event(id, status));
      expect((await deliver(msg.raw, msg.header)).status).toBe(202); // distinct events: each is NEW
    }
    await inbox.settled();
    expect(claimNow(id)).toMatchObject({ status: 'paid', paidAmountCents: 11_870 });
    expect(clinical.listRemittances(id)).toHaveLength(1);
  });

  it('a verified event that can never succeed is a 422 (the sender stops retrying): unknown claim, paid without an amount', async () => {
    const unknown = capture(event('3f1c2a8e-9b7d-4c1e-8f2a-1b2c3d4e5f60', 'accepted'));
    const r1 = await deliver(unknown.raw, unknown.header);
    expect(r1.status).toBe(422);
    expect((await r1.json()).issues[0]).toMatchObject({ path: 'claim_id', code: 'unknown_claim' });
    const id = await newClaim();
    const noAmount = capture({ ...event(id, 'paid'), paid_amount_cents: undefined });
    expect((await deliver(noAmount.raw, noAmount.header)).status).toBe(422);
    const extra = capture(event(id, 'accepted', { payer_trace: 'TRN*1*12345' })); // a field we don't know: ignored (tolerant reader)
    expect((await deliver(extra.raw, extra.header)).status).toBe(202);
  });

  it('a signed body that is not JSON: 415; the audit log never contains the secret or a signature', async () => {
    const msg = capture('event=claim.status_changed');
    expect((await deliver(msg.raw, msg.header, 'text/plain')).status).toBe(415);
    const all = h.logs.join('\n');
    expect(all).toContain('[webhook] event=evt_');
    expect(all).toContain('verify=bad-signature');
    expect(all).not.toContain(CURRENT);
    expect(all).not.toContain(PREVIOUS);
    expect(all).not.toMatch(/v1=[0-9a-f]{64}/);
  });

  it('/metrics shows the integration: received, verified, duplicates, signature failures, remittances posted', async () => {
    const m = await (await fetch(`${h.base}/metrics`)).json();
    // the paid events reconciled above: the replayed one, the ack-fast one, the out-of-order one
    expect(m.webhooks).toMatchObject({ duplicates: 10, remittancesPosted: 3 });
    expect(m.webhooks.signatureFailures).toBe(4); // tampered, missing, malformed, wrong secret
    expect(m.webhooks.stale).toBe(2);
  });
});

describe('not configured', () => {
  it('without secrets the receiver refuses everything (503): it cannot verify, so it must not accept', async () => {
    const bare = await startV1();
    try {
      const res = await fetch(`${bare.base}/v1/webhooks/claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('300');
    } finally {
      await bare.close();
    }
  });
});
