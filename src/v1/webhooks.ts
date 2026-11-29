/**
 * The inbound claim-status WEBHOOK (Ch 12 increment B, ADR-012b): the
 * clearinghouse calls US, on a public URL, with money on the line.
 *
 * The network can no longer tell us who is knocking, so identity, integrity and
 * freshness ride INSIDE the message, and are checked before anything else:
 *
 *   X-Pulsely-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + RAW body bytes)>
 *
 *   1. header present + well-formed                     401 (else)
 *   2. |now − t| ≤ 300 s                                 400 stale     (freshness, part 1)
 *   3. HMAC over the RAW bytes, constant-time compare,   401           (integrity + authenticity)
 *      against the CURRENT and the PREVIOUS secret (rotation overlap)
 *   ── only now is the body trusted enough to parse ──
 *   4. JSON + schema (tolerant: the partner may add fields), claim exists   415 / 400 / 422
 *   5. dedup on event_id → duplicate                     200           (freshness, part 2 + idempotency)
 *   6. enqueue, ACK                                      202  ← milliseconds; nothing is posted here
 *   7. a worker posts the remittance, idempotently (ledger keyed by event id;
 *      monotonic claim status, so a late or repeated event changes nothing)
 *
 * The raw bytes matter: re-serialised JSON reorders keys and rewrites numbers,
 * so a signature over the PARSED body fails on exactly the payloads that round-trip
 * differently (tests show it).
 *
 * DELIBERATELY NOT DURABLE: the inbox is in memory, so an event acked and then lost
 * to a crash is gone (the partner won't retry an acked event). Store-then-ack on a
 * durable queue is Ch 26; the theory of the dedup store is Ch 25 (borrowed on credit).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ClinicalStore } from './clinical-store.js';
import { transitionClaim } from './domain/claims.js';
import { ClaimIdSchema } from './domain/ids.js';

export const SIGNATURE_HEADER = 'x-pulsely-signature';
export const TOLERANCE_SEC = 300;
export const WEBHOOK_CHALLENGE = 'X-Pulsely-Signature realm="claims-webhook"';

export interface WebhookSecrets {
  current: string;
  /** During a rotation: the old secret, still accepted until the overlap window ends. */
  previous?: string;
}

/** HMAC-SHA256 over "<t>." + the RAW bytes. The sender does exactly this; so does the receiver. */
export function sign(secret: string, t: number, raw: Buffer): Buffer {
  return createHmac('sha256', secret).update(`${t}.`).update(raw).digest();
}
export const signatureHeader = (secret: string, t: number, raw: Buffer): string => `t=${t},v1=${sign(secret, t, raw).toString('hex')}`;

export type Verdict = { ok: true; key: 'current' | 'previous' } | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'bad-signature' };

export function verifySignature(header: string | undefined, raw: Buffer, secrets: WebhookSecrets, nowSec: number): Verdict {
  if (!header) return { ok: false, reason: 'missing' };
  let t = NaN;
  const v1: Buffer[] = [];
  for (const part of header.split(',')) {
    const [k, v = ''] = part.trim().split('=', 2);
    if (k === 't' && /^\d{1,12}$/.test(v)) t = Number(v);
    if (k === 'v1' && /^[0-9a-f]{64}$/.test(v)) v1.push(Buffer.from(v, 'hex'));
  }
  if (!Number.isFinite(t) || v1.length === 0) return { ok: false, reason: 'malformed' };
  if (Math.abs(nowSec - t) > TOLERANCE_SEC) return { ok: false, reason: 'stale' }; // cheap, and before any HMAC
  const keys: Array<['current' | 'previous', string]> = [['current', secrets.current]];
  if (secrets.previous) keys.push(['previous', secrets.previous]);
  for (const [name, secret] of keys) {
    const expected = sign(secret, t, raw);
    // equal lengths (32 bytes) by construction; timingSafeEqual: no early exit, no byte-by-byte timing oracle
    if (v1.some((given) => given.length === expected.length && timingSafeEqual(given, expected))) return { ok: true, key: name };
  }
  return { ok: false, reason: 'bad-signature' };
}

/** The partner's event, in THEIR format (snake_case). Tolerant: unknown keys are ignored, not rejected. */
export const ClaimStatusChanged = z
  .object({
    event_id: z.string().min(1).max(128),
    event: z.literal('claim.status_changed'),
    claim_id: ClaimIdSchema,
    status: z.enum(['accepted', 'paid', 'denied']),
    paid_amount_cents: z.number().int().min(0).max(1_000_000_000).optional(),
    occurred_at: z.iso.datetime({ offset: true }),
  })
  .refine((e) => e.status !== 'paid' || e.paid_amount_cents !== undefined, { message: 'a paid event carries paid_amount_cents', path: ['paid_amount_cents'] });
export type ClaimStatusEvent = z.output<typeof ClaimStatusChanged>;

export interface WebhookStats {
  received: number;
  verified: number;
  signatureFailures: number;
  stale: number;
  malformed: number;
  duplicates: number;
  queued: number;
  processed: number;
  remittancesPosted: number;
  ignoredTransitions: number;
  rotationPreviousKeyUsed: number;
}

/**
 * Dedup + queue + worker. `accept` is synchronous (check-and-set on one event
 * loop cannot interleave); the worker runs AFTER the response has been sent.
 */
export class ClaimWebhookInbox {
  readonly stats: WebhookStats = {
    received: 0,
    verified: 0,
    signatureFailures: 0,
    stale: 0,
    malformed: 0,
    duplicates: 0,
    queued: 0,
    processed: 0,
    remittancesPosted: 0,
    ignoredTransitions: 0,
    rotationPreviousKeyUsed: 0,
  };
  private readonly seen = new Map<string, number>(); // event_id → received at (ms); kept 7 days, bounded
  private readonly queue: ClaimStatusEvent[] = [];
  private draining = false;
  private idle: Array<() => void> = [];

  constructor(
    private readonly clinical: ClinicalStore,
    private readonly o: { postingLatencyMs?: number; log?: (line: string) => void; now?: () => number } = {},
  ) {}

  /** 'queued' the first time; 'duplicate' for any redelivery or replay of the same event id. */
  accept(e: ClaimStatusEvent): 'queued' | 'duplicate' {
    const now = (this.o.now ?? Date.now)();
    for (const [id, at] of this.seen) {
      if (now - at < 7 * 86_400_000 && this.seen.size < 100_000) break; // oldest first: stop at the first young entry
      this.seen.delete(id);
    }
    if (this.seen.has(e.event_id)) {
      this.stats.duplicates++;
      return 'duplicate';
    }
    this.seen.set(e.event_id, now);
    this.queue.push(e);
    this.stats.queued++;
    void this.drain();
    return 'queued';
  }

  /** Resolves when the queue is empty (tests, shutdown). */
  settled(): Promise<void> {
    return this.queue.length === 0 && !this.draining ? Promise.resolve() : new Promise((r) => this.idle.push(r));
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    await new Promise((r) => setImmediate(r)); // never inside the request: the 202 goes out first
    try {
      for (let e = this.queue.shift(); e; e = this.queue.shift()) {
        if (this.o.postingLatencyMs) await new Promise((r) => setTimeout(r, this.o.postingLatencyMs)); // the slow part, off the request path
        this.process(e);
        this.stats.processed++;
      }
    } finally {
      this.draining = false;
      for (const r of this.idle.splice(0)) r();
    }
  }

  /** Idempotent twice over: the ledger is keyed by event id, and the status only moves forward. */
  private process(e: ClaimStatusEvent): void {
    const claim = this.clinical.getClaim(e.claim_id);
    if (!claim) return void this.o.log?.(`[webhook] ${e.event_id}: claim ${e.claim_id} vanished before processing`);
    const next = transitionClaim(claim, e.status, e.paid_amount_cents ?? null);
    if (!next) {
      this.stats.ignoredTransitions++;
      return void this.o.log?.(`[webhook] ${e.event_id}: ${claim.status} → ${e.status} ignored (late, repeated or terminal)`);
    }
    this.clinical.saveClaim(next);
    if (next.status === 'paid' && next.paidAmountCents !== null) {
      if (this.clinical.postRemittance({ claimId: claim.id, eventId: e.event_id, amountCents: next.paidAmountCents, postedAt: new Date() })) this.stats.remittancesPosted++;
    }
  }
}
