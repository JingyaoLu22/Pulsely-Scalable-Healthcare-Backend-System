/**
 * RFC 9457 problem details: Pulsely's ONE error shape (Ch 10, ADR-010).
 *
 * Every error any Pulsely server sends is born from this registry: a stable
 * `type` URI (clients branch on it, it never changes meaning), a constant
 * `title` per type, the HTTP `status` echoed in the body, an occurrence-specific
 * `detail`, and `instance` = the request's correlation id (also sent as
 * X-Request-Id, also in the logs). Internals (stacks, SQL, paths) never go in a
 * problem document: they go to the logs under the same id.
 */

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';
export const PROBLEM_BASE = 'https://errors.pulsely.health/';

/**
 * The registry. Status codes follow the ADR-010 policy table:
 * 400 malformed syntax · 401 no session · 403 visible-but-not-allowed · 404 absent OR
 * not yours (existence is PHI) · 409 conflicts with current state · 412/428
 * preconditions · 422 well-formed but semantically invalid · 429 back off · 5xx ours.
 */
export const PROBLEM_TYPES = {
  'bad-request': { status: 400, title: 'Malformed request' },
  unauthorized: { status: 401, title: 'Authentication required' },
  forbidden: { status: 403, title: 'Not allowed' },
  'not-found': { status: 404, title: 'Resource not found' },
  'method-not-allowed': { status: 405, title: 'Method not allowed' },
  'not-acceptable': { status: 406, title: 'Not acceptable' },
  'request-timeout': { status: 408, title: 'Request timeout' },
  'slot-unavailable': { status: 409, title: 'Slot unavailable' },
  'idempotency-in-flight': { status: 409, title: 'Request with this Idempotency-Key still in progress' },
  'encounter-not-signed': { status: 409, title: 'Encounter not signed' }, // Ch 14: signed-before-billed
  'encounter-signed': { status: 409, title: 'Encounter already signed' }, // Ch 14: a signed note is locked
  'precondition-failed': { status: 412, title: 'Precondition failed' },
  'payload-too-large': { status: 413, title: 'Payload too large' },
  'unsupported-media-type': { status: 415, title: 'Unsupported media type' },
  validation: { status: 422, title: 'Validation failed' },
  'idempotency-key-reused': { status: 422, title: 'Idempotency-Key reused with a different request' },
  'precondition-required': { status: 428, title: 'Precondition required' },
  'too-many-requests': { status: 429, title: 'Too many requests' },
  'header-fields-too-large': { status: 431, title: 'Request header fields too large' },
  internal: { status: 500, title: 'Internal error' },
  'not-implemented': { status: 501, title: 'Not implemented' },
  'upstream-unavailable': { status: 502, title: 'Upstream service unavailable' },
  'service-unavailable': { status: 503, title: 'Service unavailable' },
  'upstream-timeout': { status: 504, title: 'Upstream deadline exceeded' },
  'http-version-not-supported': { status: 505, title: 'HTTP version not supported' },
} as const satisfies Record<string, { status: number; title: string }>;

export type ProblemType = keyof typeof PROBLEM_TYPES;

export interface ProblemDocument {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  [extension: string]: unknown;
}

export function problemDocument(type: ProblemType, detail: string, instance?: string, extensions: Record<string, unknown> = {}): ProblemDocument {
  const { status, title } = PROBLEM_TYPES[type];
  // extensions first: they can never overwrite the five standard members
  return { ...extensions, type: PROBLEM_BASE + type, title, status, detail, ...(instance === undefined ? {} : { instance }) };
}

/** Thrown by handlers; turned into a problem response by exactly one chokepoint per server. */
export class ProblemError extends Error {
  readonly status: number;
  constructor(
    readonly type: ProblemType,
    detail: string,
    readonly extensions: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(detail);
    this.name = 'ProblemError';
    this.status = PROBLEM_TYPES[type].status;
  }
}

/** For protocol-level errors that only know a status (v0's framer emits exactly these). */
export function problemTypeForStatus(status: number): ProblemType {
  switch (status) {
    case 400:
      return 'bad-request';
    case 405:
      return 'method-not-allowed';
    case 408:
      return 'request-timeout';
    case 413:
      return 'payload-too-large';
    case 431:
      return 'header-fields-too-large';
    case 501:
      return 'not-implemented';
    case 503:
      return 'service-unavailable';
    case 505:
      return 'http-version-not-supported';
    default:
      return status >= 500 ? 'internal' : 'bad-request';
  }
}
