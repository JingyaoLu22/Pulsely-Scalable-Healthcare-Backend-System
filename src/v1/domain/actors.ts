/**
 * Who is acting, as the application layer sees it (Ch 14: moved out of actor.ts so
 * use-case code never imports HTTP). How a request becomes an Actor (the lab
 * session cookie today, tokens in Ch 32) is an inbound adapter's business.
 */
import type { ProviderId } from './ids.js';

/** A clinician: their id and the patients on their care team. */
export interface Actor {
  providerId: ProviderId;
  careTeam: ReadonlySet<string>;
}

/** An integration partner (Ch 11): sees only what is routed to its organisation. */
export interface PartnerActor {
  partnerId: string;
}

/** The cursor-scoping subject of a principal (Ch 11). */
export const subjectOf = (a: Actor | PartnerActor): string => ('partnerId' in a ? `partner:${a.partnerId}` : `user:${a.providerId}`);
