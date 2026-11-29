/**
 * Row schemas: what a query's rows ARE, checked at the database boundary (Ch 15 §4).
 * A `rows as Patient[]` would be a claim pg never verified; these are the runtime check.
 */
import { z } from 'zod';

/** BIGINT ids stay strings (exact beyond 2^53, and ids are opaque anyway). */
export const BigIntId = z.string().regex(/^[1-9][0-9]*$/, 'a BIGINT id');
/** COUNT(*) is BIGINT, so pg returns text: convert ON PURPOSE, and refuse what wouldn't fit a JS number. */
export const Count = z
  .string()
  .regex(/^[0-9]+$/)
  .transform(Number)
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));
/** A calendar date stays its ISO text (src/db/pool.ts): no midnight, no time zone, no off-by-one DOB. */
export const CalendarDate = z.iso.date();

export const PatientRow = z.object({
  id: BigIntId,
  mrn: z.string(),
  full_name: z.string(),
  date_of_birth: CalendarDate,
  created_at: z.date(),
});
export type PatientRow = z.output<typeof PatientRow>;
