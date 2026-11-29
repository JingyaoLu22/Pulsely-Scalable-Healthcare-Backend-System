/**
 * Per-request context that follows the async call chain (Ch 8 §3/§4):
 * request id, and the acting clinician when known. A module-level "current
 * request" variable would be overwritten by whichever concurrent request ran
 * last, so logs and audit rows would be attributed to the wrong person.
 * AsyncLocalStorage gives every async chain its own store, with no `ctx`
 * parameter threaded through every function.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export interface RequestContext {
  requestId: string;
  actorId?: string;
  /**
   * Ch 12: the request's ABSOLUTE deadline (epoch ms), set once at the edge. Every
   * downstream call is given what is LEFT of it, so the whole call tree shares one
   * countdown instead of each hop starting a fresh timer (book §3).
   */
  deadline?: number;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(fn: () => T, init: Partial<RequestContext> = {}): T {
  return requestContext.run({ requestId: init.requestId ?? randomUUID(), ...init }, fn);
}

export function currentContext(): RequestContext | undefined {
  return requestContext.getStore();
}

/** A log line that carries the request's identity automatically. */
export function contextLine(msg: string): string {
  const ctx = currentContext();
  return ctx ? `${msg} requestId=${ctx.requestId}${ctx.actorId ? ` actor=${ctx.actorId}` : ''}` : msg;
}
