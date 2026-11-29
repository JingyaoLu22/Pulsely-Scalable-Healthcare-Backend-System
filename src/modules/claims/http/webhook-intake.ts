/**
 * The clearinghouse webhook's inbound adapter logic (Ch 12, ADR-012b), shared by
 * every transport since Ch 14: verify the HMAC over the RAW bytes (nothing is
 * parsed before), then parse, dedup and ack fast (202 new / 200 duplicate).
 */
import { ProblemError } from '../../../lib/problem.js';
import { parseOrThrow, readJson } from '../../../v1/boundary.js';
import type { IncomingHttpHeaders } from 'node:http';
import type { ClaimId } from '../../../v1/domain/ids.js';
import { ClaimStatusChanged, TOLERANCE_SEC, verifySignature, WEBHOOK_CHALLENGE, type ClaimWebhookInbox, type WebhookSecrets } from '../../../v1/webhooks.js';
import { unknownRef } from '../../shared/errors.js';

export interface WebhookReceiver {
  secrets: WebhookSecrets;
  inbox: ClaimWebhookInbox;
  log: (line: string) => void;
}

export function receiveClaimWebhook(
  w: WebhookReceiver | undefined,
  raw: Buffer,
  headers: IncomingHttpHeaders,
  signature: string | undefined,
  remote: string,
  claimExists: (id: ClaimId) => boolean,
): { status: 200 | 202; body: { eventId: string; status: string } } {
  if (!w) throw new ProblemError('service-unavailable', 'the claim webhook receiver is not configured', {}, { 'Retry-After': '300' });
  const stats = w.inbox.stats;
  stats.received++;
  const verdict = verifySignature(signature, raw, w.secrets, Math.floor(Date.now() / 1000));
  if (!verdict.ok) {
    // the audit line names the outcome and the source, never the secret or the signature
    w.log(`[webhook] verify=${verdict.reason} from=${remote} bytes=${raw.length}`);
    if (verdict.reason === 'stale') {
      stats.stale++;
      throw new ProblemError('bad-request', `signature timestamp outside the ${TOLERANCE_SEC} s tolerance window`);
    }
    if (verdict.reason === 'malformed') stats.malformed++;
    stats.signatureFailures++;
    throw new ProblemError('unauthorized', 'missing or invalid webhook signature', {}, { 'WWW-Authenticate': WEBHOOK_CHALLENGE });
  }
  stats.verified++;
  if (verdict.key === 'previous') stats.rotationPreviousKeyUsed++;
  const event = parseOrThrow(ClaimStatusChanged, readJson(headers, raw), 'the event failed validation'); // trusted bytes, now parsed
  if (!claimExists(event.claim_id)) throw unknownRef('claim_id', 'unknown_claim', 'no such claim'); // 422: retrying can't fix it
  const outcome = w.inbox.accept(event);
  w.log(`[webhook] event=${event.event_id} claim=${event.claim_id} status=${event.status} verify=ok(${verdict.key}) dedup=${outcome === 'queued' ? 'new' : 'hit'}`);
  // ACK FAST: 202 for a new event (the remittance is posted by the worker, after this response), 200 for a duplicate
  return { status: outcome === 'queued' ? 202 : 200, body: { eventId: event.event_id, status: outcome } };
}
