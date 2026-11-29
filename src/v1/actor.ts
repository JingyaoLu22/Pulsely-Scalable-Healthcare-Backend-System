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
import { LAB_CHALLENGE, sessionFromCookie } from '../v0/lab-sessions.js';
import { ProviderIdSchema, type ProviderId } from './domain/ids.js';
import { currentContext } from './context.js';

export interface Actor {
  providerId: ProviderId;
  careTeam: ReadonlySet<string>;
}

export function requireActor(req: IncomingMessage): Actor {
  const session = sessionFromCookie(req.headers.cookie);
  if (!session) throw new ProblemError('unauthorized', 'sign in required', {}, { 'WWW-Authenticate': LAB_CHALLENGE });
  const ctx = currentContext();
  if (ctx) ctx.actorId = session.clinicianId; // every log line from here on names the actor
  return { providerId: ProviderIdSchema.parse(session.clinicianId), careTeam: new Set(session.careTeam) };
}
