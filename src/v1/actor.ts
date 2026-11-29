/**
 * Who is asking. Still the lab session STUB (Ch 6; real authentication is Ch 32),
 * but every v1 route now asks the same question the same way: no session is a
 * 401 problem with `WWW-Authenticate` (the policy table's "401 + WWW-Authenticate").
 * Statelessness (Ch 10 §3): the identity travels IN the request (the cookie names
 * a session the server can look up); nothing about the caller is remembered
 * between requests in a variable on this box.
 */
import type { IncomingMessage } from 'node:http';
import { ProblemError } from '../lib/problem.js';
import { LAB_CHALLENGE, principalFromCookie } from '../v0/lab-sessions.js';
import { ProviderIdSchema, type ProviderId } from './domain/ids.js';
import { currentContext } from './context.js';

export interface Actor {
  providerId: ProviderId;
  careTeam: ReadonlySet<string>;
}

/** An integration partner (Ch 11): sees only what is routed to its organisation. */
export interface PartnerActor {
  partnerId: string;
}

const unauthorized = () => new ProblemError('unauthorized', 'sign in required', {}, { 'WWW-Authenticate': LAB_CHALLENGE });
const name = (id: string) => {
  const ctx = currentContext();
  if (ctx) ctx.actorId = id; // every log line from here on names the actor
};

/** A CLINICIAN. A partner credential here is a route-level 403 (it reveals nothing about any one resource). */
export function requireActor(req: IncomingMessage): Actor {
  const p = principalFromCookie(req.headers.cookie);
  if (!p) throw unauthorized();
  name(p.kind === 'clinician' ? p.clinicianId : p.partnerId);
  if (p.kind === 'partner') throw new ProblemError('forbidden', 'integration partners have no clinical access; they may read the orders routed to them');
  return { providerId: ProviderIdSchema.parse(p.clinicianId), careTeam: new Set(p.careTeam) };
}

/** A clinician OR a partner (the orders surface serves both). */
export function requireClinicianOrPartner(req: IncomingMessage): Actor | PartnerActor {
  const p = principalFromCookie(req.headers.cookie);
  if (!p) throw unauthorized();
  if (p.kind === 'partner') {
    name(p.partnerId);
    return { partnerId: p.partnerId };
  }
  name(p.clinicianId);
  return { providerId: ProviderIdSchema.parse(p.clinicianId), careTeam: new Set(p.careTeam) };
}

/** Who a route admits (Ch 13: declared on the route, checked by the pipeline BEFORE validation). */
export type AuthRequirement = 'clinician' | 'principal';

/** The pipeline's authentication link: 401 without a session, 403 for a principal this route doesn't admit. */
export function authenticate(req: IncomingMessage, required: AuthRequirement): void {
  if (required === 'clinician') requireActor(req);
  else requireClinicianOrPartner(req);
}
