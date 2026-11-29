/**
 * POST /encounters: request and response CONTRACTS (Ch 9 Ex 1), plus the
 * free-text `reason` gate that Ch 9 Ex 4 attacks with a ReDoS payload.
 */
import { z } from 'zod';
import type { Encounter } from '../domain/encounters.js';
import { PatientIdSchema } from '../domain/ids.js';

// A "word": letters, digits and common clinical punctuation.
const W = String.raw`[\p{L}\p{N},.:;'"()/&+#%-]`;

/**
 * The NAIVE reason check (LAB ONLY): "words separated by single spaces", written the
 * obvious way, with a quantified group inside a quantifier. On a near-miss like
 * "aaaa…a!" the engine tries every way to split the run of letters into words:
 * exponential backtracking, synchronously, on the event loop (Ch 9 Ex 4).
 */
export const NAIVE_REASON = new RegExp(String.raw`^(${W}+\s?)*$`, 'u');
/** The SAME language, unambiguous: each \s forces a word boundary, so matching is linear. */
export const SAFE_REASON = new RegExp(String.raw`^(?:${W}+(?:\s${W}+)*\s?)$`, 'u');

export const REASON_MAX = 500;
export type ReasonGate = 'naive' | 'bounded' | 'safe';
export const REASON_GATES: readonly ReasonGate[] = ['naive', 'bounded', 'safe'];

const msg = 'reason: words separated by single spaces';
/**
 * - naive  : catastrophic regex, no length bound (only the 1 MiB body cap)
 * - bounded: length bound FIRST (`.pipe` stops before the regex runs), same catastrophic regex
 * - safe   : length bound first + the linear regex (production)
 */
export function reasonSchema(gate: ReasonGate) {
  switch (gate) {
    case 'naive':
      return z.string().regex(NAIVE_REASON, msg);
    case 'bounded':
      return z.string().min(1).max(REASON_MAX).pipe(z.string().regex(NAIVE_REASON, msg));
    case 'safe':
      return z.string().min(1).max(REASON_MAX).pipe(z.string().regex(SAFE_REASON, msg));
  }
}

export function createEncounterRequest(gate: ReasonGate = 'safe') {
  return z.strictObject({
    patientId: PatientIdSchema,
    reason: reasonSchema(gate),
    durationMinutes: z.number().int().min(5).max(480),
    scheduledFor: z.iso.datetime({ offset: true }),
  });
}
export type CreateEncounterRequest = z.output<ReturnType<typeof createEncounterRequest>>;

/**
 * PUT /encounters/{id}: the EDITABLE representation, replaced as a whole (Ch 10).
 * patientId, status and the server-owned fields are not editable here, so sending
 * them is a 422 (strict), not a silent no-op.
 *
 * Ch 11 EXPAND phase of the `note` → `noteContent` rename (Ex 4): the input is
 * WIDENED (a safe change) to accept either name. Old clients keep sending `note`;
 * new ones send `noteContent`. Both at once must agree. The domain sees one `note`.
 */
const NoteText = z.string().max(20_000);
export function replaceEncounterRequest(gate: ReasonGate = 'safe') {
  return z
    .strictObject({
      reason: reasonSchema(gate),
      durationMinutes: z.number().int().min(5).max(480),
      scheduledFor: z.iso.datetime({ offset: true }),
      note: NoteText.optional(),
      noteContent: NoteText.optional(),
    })
    .superRefine((v, ctx) => {
      if (v.note === undefined && v.noteContent === undefined)
        ctx.addIssue({ code: 'custom', path: ['noteContent'], message: 'noteContent is required (or the deprecated note)' });
      if (v.note !== undefined && v.noteContent !== undefined && v.note !== v.noteContent)
        ctx.addIssue({ code: 'custom', path: ['note'], message: 'note (deprecated) and noteContent disagree; send noteContent only' });
    })
    .transform((v) => ({ reason: v.reason, durationMinutes: v.durationMinutes, scheduledFor: v.scheduledFor, note: v.noteContent ?? v.note ?? '' }));
}
export type ReplaceEncounterRequest = z.output<ReturnType<typeof replaceEncounterRequest>>;

export interface EncounterResponse {
  id: string;
  patientId: string;
  reason: string;
  durationMinutes: number;
  scheduledFor: string;
  /** DEPRECATED (Ch 11): same value as noteContent. Removed only when its read metric is zero (ADR-011 c). */
  note: string;
  noteContent: string;
  status: Encounter['status'];
  createdAt: string;
  updatedAt: string;
  /** Ch 14: when the rendering provider signed the note; null while unsigned. */
  signedAt: string | null;
}

/** Explicit mapping: a field added to the entity (createdBy, version, providerId…) does NOT leak by default. */
export function toEncounterResponse(e: Encounter): EncounterResponse {
  return {
    id: e.id,
    patientId: e.patientId,
    reason: e.reason,
    durationMinutes: e.durationMinutes,
    scheduledFor: e.scheduledFor.toISOString(),
    note: e.note, // EXPAND: dual-emit, identical values
    noteContent: e.note,
    status: e.status,
    createdAt: e.createdAt.toISOString(),
    updatedAt: e.updatedAt.toISOString(),
    signedAt: e.signedAt ? e.signedAt.toISOString() : null, // Ch 14 (additive)
  };
}
