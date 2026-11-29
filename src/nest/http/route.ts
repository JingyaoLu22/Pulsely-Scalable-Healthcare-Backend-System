/**
 * Route METADATA (Ch 14 §4 "Reading route metadata"): each handler DECLARES its
 * contract template, its rate-limit policy and who may call it; generic guards read
 * the declarations through the Reflector. The decision lives once, in a guard; the
 * POLICY is declared per handler, so "is every PHI route guarded?" is auditable
 * (tests/nest/ch14-architecture.test.ts reads these back for every route).
 */
import type { IncomingMessage } from 'node:http';
import { applyDecorators, createParamDecorator, Delete, Get, Post, Put, SetMetadata, type ExecutionContext } from '@nestjs/common';
import { ProblemError } from '../../lib/problem.js';
import type { Actor, PartnerActor } from '../../v1/domain/actors.js';
import type { Budget, Tier } from '../../v1/rate-limit.js';

export const ROUTE_POLICY = 'pulsely:route';
export const ROLES = 'pulsely:roles';

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
export interface RoutePolicy {
  method: Method;
  /** The OpenAPI template, exactly as in api/openapi.yaml (`/encounters/{encounterId}`). */
  template: string;
  cost: number;
  budget: Budget;
  onLimiterFailure: 'open' | 'closed';
  anonTier?: Tier;
}

/** OpenAPI template → the Express/Nest path syntax: `{id}` → `:id`. */
export const routePath = (template: string) => template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, ':$1');

const VERB = { GET: Get, POST: Post, PUT: Put, DELETE: Delete } as const;

/** A contract operation: the Nest route (under each controller prefix) + its policy (ADR-011 b). */
export function Route(method: Method, template: string, p: Partial<Omit<RoutePolicy, 'method' | 'template'>> = {}) {
  const policy: RoutePolicy = {
    method,
    template,
    cost: p.cost ?? 1,
    budget: p.budget ?? (method === 'GET' ? 'read' : 'write'),
    onLimiterFailure: p.onLimiterFailure ?? 'open',
    ...(p.anonTier ? { anonTier: p.anonTier } : {}),
  };
  return applyDecorators(VERB[method](routePath(template).slice(1)), SetMetadata(ROUTE_POLICY, policy));
}

export type Role = 'clinician' | 'partner';
/** The book's @Roles: who may call this handler (checked by AuthGuard BEFORE any input is read). */
export const Roles = (...roles: [Role, ...Role[]]) => SetMetadata(ROLES, roles);
/** An explicit "anyone": a route with neither @Roles nor @Public is refused (deny by default). */
export const Public = () => SetMetadata(ROLES, []);

// ── who is asking, after AuthGuard ran (outside `req`: no untyped bag) ──────
const principals = new WeakMap<IncomingMessage, Actor | PartnerActor>();
export const rememberPrincipal = (req: IncomingMessage, who: Actor | PartnerActor) => void principals.set(req, who);

const unknownPrincipal = () => new ProblemError('internal', 'the route reads a principal its @Roles does not establish');

/** The authenticated clinician (the route must be @Roles('clinician')). */
export const Clinician = createParamDecorator((_: unknown, ctx: ExecutionContext): Actor => {
  const who = principals.get(ctx.switchToHttp().getRequest<IncomingMessage>());
  if (!who || 'partnerId' in who) throw unknownPrincipal();
  return who;
});
/** A clinician or a partner (the route must be @Roles('clinician', 'partner')). */
export const Principal = createParamDecorator((_: unknown, ctx: ExecutionContext): Actor | PartnerActor => {
  const who = principals.get(ctx.switchToHttp().getRequest<IncomingMessage>());
  if (!who) throw unknownPrincipal();
  return who;
});
