/** Time as a dependency (Ch 14): a use case asks for "now" instead of summoning `new Date()`, so a test can fix it. */
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };
