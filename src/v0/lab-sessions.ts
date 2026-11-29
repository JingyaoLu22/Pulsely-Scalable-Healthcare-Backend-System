/**
 * LAB SESSION STUB (Ch 6 Exercise 4: the cache-safety drill).
 *
 * This is NOT authentication. It's a fixed table of synthetic sessions, so the
 * chart endpoint can give DIFFERENT answers to different clinicians at the SAME
 * URL. That is the precondition for a cache leaking one clinician's view to
 * another. Real identity arrives later in the book: guards and middleware in
 * Ch 13/14, OIDC, rotating tokens, RBAC and RLS in Ch 32.
 * All identities are synthetic.
 */

export interface LabSession {
  clinicianId: string;
  displayName: string;
  /** Patients this clinician may see (a stand-in for care-team assignment). */
  careTeam: readonly string[];
}

// A Map, not an object literal: a cookie value of `constructor` or `__proto__` must
// find NOTHING. With `SESSIONS[name]` on a plain object it found Object.prototype
// members, and a client's garbage cookie became a 500 (found in Ch 10).
const SESSIONS = new Map<string, LabSession>([
  ['sess-reyes', { clinicianId: 'c-reyes', displayName: 'Dr. Ana Reyes (synthetic)', careTeam: ['p-1001', 'p-1003'] }],
  ['sess-okafor', { clinicianId: 'c-okafor', displayName: 'Dr. Femi Okafor (synthetic)', careTeam: ['p-1002'] }],
  // Ch 10: a COVERING clinician on Dr. Reyes's patients: can see and edit those
  // encounters but is not the rendering provider, which makes 403 (visible, not allowed) reachable.
  ['sess-nakamura', { clinicianId: 'c-nakamura', displayName: 'Dr. Kenji Nakamura (synthetic)', careTeam: ['p-1001', 'p-1003'] }],
]);

export const SESSION_COOKIE = 'pulsely_session';

/** What a 401 challenges with (Ch 10 policy: 401 + WWW-Authenticate). Not a registered scheme; Ch 32 moves to `Bearer`. */
export const LAB_CHALLENGE = 'Cookie realm="pulsely", cookie="pulsely_session"';

/** Parse a Cookie header and return the lab session it names, if any. */
export function sessionFromCookie(cookieHeader: string | undefined): LabSession | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) return SESSIONS.get(part.slice(eq + 1).trim());
  }
  return undefined;
}
