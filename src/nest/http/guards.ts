/**
 * The GUARD slot (Ch 14 §4): "may this request proceed at all?" Three global guards,
 * run in this order for every handler (registration order, AppModule):
 *
 *   RateLimitGuard   label the route, flag the deprecated alias, charge the bucket (429)
 *   AuthGuard        @Roles → 401 / 403, BEFORE anything reads the body or the query
 *   NegotiationGuard Accept without JSON → 406 (not for DELETE: nothing to negotiate)
 *
 * Then pipes validate (400/413/415/422). Guards before pipes is the book's
 * DoS-resistant ordering, and the Ch 13 order invariant, enforced by the framework.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ProblemError } from '../../lib/problem.js';
import { setRouteLabel } from '../../express/app.js';
import { requireActor, requireClinicianOrPartner } from '../../v1/actor.js';
import type { V1Services } from '../../v1/app.js';
import { requireJsonAcceptable } from '../../v1/http.js';
import { fullUrl } from '../../v1/resources.js';
import { KERNEL } from '../tokens.js';
import { rememberPrincipal, ROLES, ROUTE_POLICY, type Role, type RoutePolicy } from './route.js';

const http = (ctx: ExecutionContext) => ({ req: ctx.switchToHttp().getRequest<IncomingMessage>(), res: ctx.switchToHttp().getResponse<ServerResponse>() });

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(KERNEL) private readonly kernel: V1Services,
  ) {}
  canActivate(ctx: ExecutionContext): boolean {
    const policy = this.reflector.get<RoutePolicy | undefined>(ROUTE_POLICY, ctx.getHandler());
    if (!policy) return true; // GraphQL charges by complexity itself; the catch-all serves ops/v0 routes
    const { req, res } = http(ctx);
    const url = fullUrl(req);
    const versioned = url.startsWith('/v1/');
    setRouteLabel(req, `${req.method ?? 'GET'} ${versioned ? '/v1' : ''}${policy.template}`);
    this.kernel.apiVersions[versioned ? 'v1' : 'unversioned']++;
    if (!versioned) this.kernel.markDeprecated(res, new URL(url, 'http://pulsely.invalid').pathname); // ADR-011 c
    this.kernel.rateLimit(req, res, policy); // 429 + Retry-After (a sync throw: the filter answers)
    return true;
  }
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const roles = this.reflector.get<Role[] | undefined>(ROLES, ctx.getHandler());
    // DENY BY DEFAULT: a handler that declares neither @Roles nor @Public never runs
    if (roles === undefined) throw new ProblemError('internal', `${ctx.getClass().name}.${ctx.getHandler().name} declares no access policy`);
    if (roles.length === 0) return true; // @Public()
    const { req } = http(ctx);
    rememberPrincipal(req, roles.includes('partner') ? requireClinicianOrPartner(req) : requireActor(req)); // 401 / 403
    return true;
  }
}

@Injectable()
export class NegotiationGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const policy = this.reflector.get<RoutePolicy | undefined>(ROUTE_POLICY, ctx.getHandler());
    if (policy && policy.method !== 'DELETE') requireJsonAcceptable(http(ctx).req); // 406
    return true;
  }
}
