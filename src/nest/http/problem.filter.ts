/**
 * The EXCEPTION-FILTER slot (Ch 14 §4): the one place a thrown thing becomes HTTP.
 * It hands every error to the same chokepoint the other transports use (the kernel's
 * `fail`: ProblemError → its registry type; a Claims domain error → its mapped
 * problem; anything else → a generic 500, stack in the log only).
 * A Nest HttpException (the framework's own errors) is translated by status first.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Catch, HttpException, Inject, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { PROBLEM_TYPES, ProblemError, type ProblemType } from '../../lib/problem.js';
import { requestIdOf } from '../../express/app.js';
import type { V1Services } from '../../v1/app.js';
import { KERNEL } from '../tokens.js';

const BY_STATUS = new Map<number, ProblemType>();
const isProblemType = (k: string): k is ProblemType => k in PROBLEM_TYPES;
for (const type of Object.keys(PROBLEM_TYPES).filter(isProblemType)) {
  const { status } = PROBLEM_TYPES[type];
  if (!BY_STATUS.has(status)) BY_STATUS.set(status, type);
}

export function fromHttpException(e: HttpException): ProblemError {
  const type = BY_STATUS.get(e.getStatus()) ?? 'internal';
  return new ProblemError(type, type === 'internal' ? 'An unexpected error occurred.' : e.message);
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(@Inject(KERNEL) private readonly kernel: V1Services) {}
  catch(exception: unknown, host: ArgumentsHost): void {
    const req = host.switchToHttp().getRequest<IncomingMessage>();
    const res = host.switchToHttp().getResponse<ServerResponse>();
    const err = exception instanceof HttpException ? fromHttpException(exception) : exception;
    this.kernel.fail(res, err, requestIdOf(req), `${req.method ?? ''} ${req.url ?? ''}`);
  }
}
