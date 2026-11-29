/** Helpers shared by the Nest contract controllers (Ch 14). */
import type { IncomingMessage } from 'node:http';
import type { PageRequest } from '../../modules/shared/paging.js';
import { fullUrl } from '../../v1/resources.js';

/** Every contract controller answers under /v1 AND at the deprecated unversioned alias (ADR-011 c). */
export const CONTRACT = ['v1', ''];

/** The keyset-page request of a collection call: the path (for the cursor scope) + the parsed limit/cursor. */
export const pageRequest = (req: IncomingMessage, q: { limit: number; cursor?: string | undefined }): PageRequest => ({
  path: new URL(fullUrl(req), 'http://pulsely.invalid').pathname,
  limit: q.limit,
  cursor: q.cursor,
});
