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

const SESSIONS: Record<string, LabSession> = {
  'sess-reyes': { clinicianId: 'c-reyes', displayName: 'Dr. Ana Reyes (synthetic)', careTeam: ['p-1001', 'p-1003'] },
  'sess-okafor': { clinicianId: 'c-okafor', displayName: 'Dr. Femi Okafor (synthetic)', careTeam: ['p-1002'] },
};

export const SESSION_COOKIE = 'pulsely_session';

/** Parse a Cookie header and return the lab session it names, if any. */
export function sessionFromCookie(cookieHeader: string | undefined): LabSession | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) return SESSIONS[part.slice(eq + 1).trim()];
  }
  return undefined;
}
