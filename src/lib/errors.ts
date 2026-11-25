/**
 * A thrown value is just another untrusted input crossing a boundary (Ch 9 §6):
 * `catch (e)` binds `unknown`, and `throw "oops"` or `throw { code: 1 }` are
 * legal JavaScript. Narrow before use, never `(e as Error).message`.
 */

export function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(typeof e === 'string' ? e : `non-Error thrown: ${safeString(e)}`);
}

export function errorMessage(e: unknown): string {
  return toError(e).message;
}

export function errorStack(e: unknown): string {
  const err = toError(e);
  return err.stack ?? err.message;
}

/** The `code` of a Node system error (ENOENT, EMFILE, …), if the value has one. */
export function errnoCode(e: unknown): string | undefined {
  if (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string') return e.code;
  return undefined;
}

function safeString(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}
