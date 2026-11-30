/**
 * Branded identifiers (Ch 9 §3). Structurally, every id is "just a string", so
 * the compiler would happily pass a patient id where an encounter id belongs,
 * which in a chart attaches one patient's note to another patient. A brand makes
 * them distinct types at compile time (erased at runtime, zero cost).
 *
 * The ONLY way to obtain a branded id is to PARSE one: the schema checks the
 * runtime shape and mints the brand in the same step (parse, don't validate).
 */
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { z } from 'zod';

export const PatientIdSchema = z.string().regex(/^p-\d{4}$/, 'expected a patient id like p-1001').brand<'PatientId'>();
export type PatientId = z.infer<typeof PatientIdSchema>;

export const ProviderIdSchema = z.string().regex(/^c-[a-z]{1,32}$/, 'expected a clinician id like c-reyes').brand<'ProviderId'>();
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const EncounterIdSchema = z.uuid().brand<'EncounterId'>();
export type EncounterId = z.infer<typeof EncounterIdSchema>;

export const ClaimIdSchema = z.uuid().brand<'ClaimId'>();
export type ClaimId = z.infer<typeof ClaimIdSchema>;

/**
 * Server-minted ids go through the same schema: no `as EncounterId` anywhere.
 *
 * Encounters (Ch 19, ADR-018): RANDOM (UUIDv4). An encounter id leaves the database in
 * URLs, logs and partner payloads, and a UUIDv7 would publish its creation time, i.e.
 * when this patient was seen. Order never came from the id anyway: every encounter sort
 * is (createdAt or scheduledFor, id), the id only breaks ties.
 *
 * Claims: still UUIDv7 (Ch 10) until they move to Postgres (Ch 25-26), where ADR-018
 * applies to them too.
 */
export const newEncounterId = (): EncounterId => EncounterIdSchema.parse(randomUUID());
export const newClaimId = (): ClaimId => ClaimIdSchema.parse(randomUUIDv7());
