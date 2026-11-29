/**
 * Pulsely on Express (Ch 13): the same contract (api/openapi.yaml, /v1; the SDL;
 * the ops and v0 routes), with every cross-cutting concern written ONCE as a
 * middleware link, in a DELIBERATE order. The order is data (STACK, ROUTE_CHAIN),
 * so tests can build a misordered app and prove the ordering tests catch it.
 *
 *   1 requestContext   id + deadline + drain tracking FIRST: every later line shares the id
 *   2 securityHeaders  helmet: cheap, unconditional, before any work
 *   3 cors             decide cross-origin before spending effort
 *   4 rateLimit        shed load BEFORE auth and data work (ADR-011 b; book §8)
 *   5 accessLog        sees every request that got this far, and times it to the end
 *   6 bodyParser       bytes read ONCE, capped, for the routes this app owns
 *   7 routes           per route: authenticate → negotiate → validate → handle
 *   8 notFound         fallthrough: a ruling, never a hang
 *   9 errorMapper      LAST and 4-ARG: the only place a thrown thing becomes HTTP
 *
 * The handlers are the Ch 10-12 controllers (src/v1/resources.ts): the framework is
 * just the emitter (Ch 10 §4). What Express replaces is the hand-written dispatch.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import cors from 'cors';
import express, { type ErrorRequestHandler, type NextFunction, type Request, type RequestHandler, type Response, type Router as ExpressRouter } from 'express';
import helmet from 'helmet';
import { ProblemError, type ProblemType } from '../lib/problem.js';
import { authenticate } from '../v1/actor.js';
import { createV1, type V1Options, type V1Services } from '../v1/app.js';
import { contextLine, runWithContext } from '../v1/context.js';
import { presetBody, requireJsonAcceptable } from '../v1/http.js';
import { fullUrl } from '../v1/resources.js';
import type { BaseContext, RouteEntry } from '../v1/router.js';

export const STACK = ['requestContext', 'securityHeaders', 'cors', 'rateLimit', 'accessLog', 'bodyParser', 'routes', 'notFound', 'errorMapper'] as const;
export type StackLink = (typeof STACK)[number];
export const ROUTE_CHAIN = ['authenticate', 'negotiate', 'validate', 'handle'] as const;
export type RouteLink = (typeof ROUTE_CHAIN)[number];

export interface ExpressAppOptions {
  /** Browser origins allowed to call the API with credentials (CORS). */
  corsOrigins?: readonly string[];
  /** TESTS/LABS ONLY: build the stack in another order, to prove the ordering tests catch it. */
  order?: readonly StackLink[];
  routeOrder?: readonly RouteLink[];
  /** TESTS ONLY: called as each per-route link runs ("validation never ran" is then observable). */
  trace?: (link: RouteLink, req: Request) => void;
}

/** The v0 domain routes this service still serves through v0's handler (Part I code, kept). */
export const V0_ROUTES = ['/', '/healthz', '/readyz', '/reference/formulary', '/patients/:patientId/chart', '/patients/:patientId/vitals', '/patients/:patientId/documents', '/patients/:patientId/documents/:n'];

const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;
const EXPOSED = ['ETag', 'Location', 'X-Request-Id', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After', 'Deprecation', 'Sunset', 'Link', 'Idempotent-Replayed', 'Allow'];
const ALLOWED = ['Content-Type', 'Idempotency-Key', 'If-Match', 'If-None-Match', 'Pulsely-Client', 'X-Request-Id', 'Accept'];

/** Per-request state OUTSIDE `req`: no untyped `req.anything` bag (book §2: the shared mutable `req` is the weak seam). */
interface RequestState {
  requestId: string;
  label: string;
}
const states = new WeakMap<IncomingMessage, RequestState>();
const state = (req: IncomingMessage): RequestState => states.get(req) ?? { requestId: 'unknown', label: `${req.method} (no route)` };

/** The Express-4 discipline: hand a rejected Promise to next(). (Express 5 also does this natively; Ex 3 shows both.) */
export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler =>
  (req, res, next) =>
    void Promise.resolve(fn(req, res, next)).catch(next);

/** OpenAPI template → Express path: `/encounters/{encounterId}` → `/encounters/:encounterId`. */
export const expressPath = (template: string) => template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, ':$1');
const paramNames = (template: string) => [...template.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)].map((m) => m[1] ?? '');

/** The Ch 10-12 controllers take a BaseContext; build one from Express's req. */
function contextFor(req: Request, res: Response, template: string): BaseContext {
  const params = paramNames(template).map((n) => {
    const v = req.params[n];
    return typeof v === 'string' ? v : '';
  });
  return { req, res, url: new URL(fullUrl(req), 'http://pulsely.invalid'), params };
}

/**
 * body-parser's OWN errors → the problem registry. Matched by its exact `type`
 * strings: a looser "has a string `type`" test also matches our ProblemError
 * (whose `type` is the problem slug) and rewrote every 401/406/400 as a body
 * error (found by the conformance run, Ch 13).
 */
const BODY_PARSER_ERRORS: Readonly<Record<string, ProblemType>> = {
  'entity.too.large': 'payload-too-large',
  'encoding.unsupported': 'unsupported-media-type',
  'charset.unsupported': 'unsupported-media-type',
  'request.aborted': 'bad-request',
  'request.size.invalid': 'bad-request',
  'stream.encoding.set': 'bad-request',
  'stream.not.readable': 'bad-request',
};
function bodyParserProblem(err: unknown): ProblemError | undefined {
  if (err instanceof ProblemError || typeof err !== 'object' || err === null || !('type' in err) || typeof err.type !== 'string') return undefined;
  const type = BODY_PARSER_ERRORS[err.type];
  if (!type) return undefined;
  return new ProblemError(type, type === 'payload-too-large' ? 'body exceeds the size limit' : 'the request body could not be read');
}

/** Per-request accessors for the other pipelines (Ch 14: Nest's guards and filter use them). */
export const requestIdOf = (req: IncomingMessage): string => state(req).requestId;
export const setRouteLabel = (req: IncomingMessage, label: string): void => {
  const s = states.get(req);
  if (s) s.label = label;
};

/**
 * The cross-cutting links that run on the RAW request, before any route is known
 * (Ch 13). Ch 14: Nest's middleware slot runs these same functions.
 */
export function crossCuttingLinks(o: V1Options, services: V1Services, x: Pick<ExpressAppOptions, 'corsOrigins'> = {}) {
  const requestContext: RequestHandler = (req, res, next) => {
    const inbound = String(req.headers['x-request-id'] ?? '');
    const requestId = REQUEST_ID.test(inbound) ? inbound : randomUUID();
    states.set(req, { requestId, label: `${req.method} (no route)` });
    res.setHeader('X-Request-Id', requestId);
    o.lifecycle.track?.(new Promise<void>((r) => res.once('close', () => r()))); // ADR-008: the drain waits for this response
    runWithContext(() => next(), { requestId, deadline: Date.now() + (o.requestBudgetMs ?? 2_000) });
  };

  const securityHeaders = helmet({
    // an API serves JSON, never a document: nothing may be loaded or framed
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-site' },
    xFrameOptions: { action: 'deny' }, // agree with frame-ancestors 'none' (helmet's default is SAMEORIGIN)
  });

  const corsLink = cors({
    origin: [...(x.corsOrigins ?? ['https://app.pulsely.example'])],
    credentials: true, // the session cookie (Ch 32 moves to bearer tokens)
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ALLOWED,
    exposedHeaders: EXPOSED,
    maxAge: 600,
  });

  const accessLog: RequestHandler = (req, res, next) => {
    const started = performance.now();
    const s = state(req);
    res.once('finish', () => {
      services.count(s.label, res.statusCode);
      o.log(contextLine(`[req] ${req.method} ${req.originalUrl} → ${res.statusCode} ${(performance.now() - started).toFixed(1)}ms`));
    });
    next();
  };

  return { requestContext, securityHeaders, cors: corsLink, accessLog };
}

export function createExpressApp(o: V1Options, x: ExpressAppOptions = {}): { app: express.Express; services: V1Services } {
  const { services } = createV1(o);
  const { contract, ops } = services;
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false); // validators are ours (encounter versions), never a hash of whatever we sent
  app.set('query parser', false); // handlers parse the URL themselves (schemas); qs would only add attack surface

  const { requestContext, securityHeaders, cors: corsLink, accessLog } = crossCuttingLinks(o, services, x);

  /** Which contract path a request addresses, and whether it came in versioned. */
  const contractPath = (path: string) => (path.startsWith('/v1/') ? { versioned: true, path: path.slice(3) } : { versioned: false, path });
  const ownsBody = (req: Request) => req.path === '/graphql' || contract.templateFor(contractPath(req.path).path) !== undefined;

  // ── the links ──────────────────────────────────────────────────────────────



  const rateLimit: RequestHandler = (req, res, next) => {
    let match;
    try {
      match = contract.match(req.method, contractPath(req.path).path);
    } catch {
      return next(); // a known path with a wrong method: the route answers 405
    }
    if (match) services.rateLimit(req, res, match.meta); // a sync throw (429/503): Express puts it on the error lane
    next();
  };


  const raw = express.raw({ type: () => true, limit: o.maxBodyBytes });
  const bodyParser: RequestHandler = (req, res, next) => {
    if (!ownsBody(req)) return next(); // the ops and v0 routes stream their own bodies (the FHIR route allows 64 MB)
    raw(req, res, (err?: unknown) => {
      if (err) return next(err);
      if (Buffer.isBuffer(req.body)) presetBody(req, req.body); // the stream is drained now: hand the bytes over
      next();
    });
  };

  const notFound: RequestHandler = (req, _res, next) => next(new ProblemError('not-found', `no resource at ${req.path}`));

  // FOUR parameters, even though `_next` is unused: arity is the only thing that puts it on the error lane.
  const errorMapper: ErrorRequestHandler = (err: unknown, req, res, _next) => {
    services.fail(res, bodyParserProblem(err) ?? err, state(req).requestId, `${req.method} ${req.originalUrl}`);
  };

  // ── the routes ─────────────────────────────────────────────────────────────
  const methodNotAllowed =
    (allow: string): RequestHandler =>
    (req, _res, next) =>
      next(new ProblemError('method-not-allowed', `${req.method} is not supported on ${req.path}; use ${allow}`, {}, { Allow: allow }));

  const routeOrder = x.routeOrder ?? ROUTE_CHAIN;
  function contractRoutes(versioned: boolean): ExpressRouter {
    const router = express.Router({ strict: true, caseSensitive: true });
    const byTemplate = new Map<string, RouteEntry[]>();
    for (const e of contract.entries()) byTemplate.set(e.template, [...(byTemplate.get(e.template) ?? []), e]);
    for (const [template, entries] of byTemplate) {
      const path = expressPath(template);
      for (const e of entries) {
        const links: Record<RouteLink, RequestHandler> = {
          authenticate: (req, _res, next) => {
            if (e.meta.auth) authenticate(req, e.meta.auth); // 401/403: before anything reads the input
            next();
          },
          negotiate: (req, _res, next) => {
            if (req.method !== 'DELETE') requireJsonAcceptable(req); // 406
            next();
          },
          validate: (req, res, next) => {
            e.validate(contextFor(req, res, template)); // 400 with field issues, before the handler
            next();
          },
          handle: asyncHandler((req, res) => e.run(contextFor(req, res, template))),
        };
        const label: RequestHandler = (req, res, next) => {
          state(req).label = `${req.method} ${versioned ? '/v1' : ''}${template}`;
          services.apiVersions[versioned ? 'v1' : 'unversioned']++;
          if (!versioned) services.markDeprecated(res, req.path); // ADR-011 c
          next();
        };
        const traced = (l: RouteLink): RequestHandler => {
          const link = links[l];
          const trace = x.trace;
          return trace ? (req, res, next) => (trace(l, req), link(req, res, next)) : link;
        };
        const chain = [label, ...routeOrder.map(traced)];
        if (e.method === 'GET') router.get(path, chain);
        else if (e.method === 'POST') router.post(path, chain);
        else if (e.method === 'PUT') router.put(path, chain);
        else if (e.method === 'DELETE') router.delete(path, chain);
      }
      const methods = new Set(entries.map((e) => e.method));
      if (methods.has('GET')) methods.add('HEAD'); // Express answers HEAD with the GET route
      router.all(path, (req, res, next) => {
        state(req).label = `${req.method} ${versioned ? '/v1' : ''}${template}`;
        if (!versioned) services.markDeprecated(res, req.path);
        next();
      }, methodNotAllowed([...methods].join(', ')));
    }
    return router;
  }

  function opsRoutes(): ExpressRouter {
    const router = express.Router({ strict: true, caseSensitive: true });
    for (const e of ops.entries()) {
      const path = expressPath(e.template);
      const label: RequestHandler = (req, _res, next) => {
        state(req).label = `${req.method} ${e.template}`;
        next();
      };
      // no HEAD for ops routes: Express would run the GET handler (a whole DB export) and discard the body
      if (e.method === 'GET') router.head(path, label, methodNotAllowed('GET'));
      const handle = asyncHandler((req, res) => e.run(contextFor(req, res, e.template)));
      if (e.method === 'GET') router.get(path, label, handle);
      else if (e.method === 'POST') router.post(path, label, handle);
      router.all(path, label, methodNotAllowed(e.method));
    }
    return router;
  }

  const routes = express.Router({ strict: true, caseSensitive: true });
  routes.use('/v1', contractRoutes(true));
  routes.post('/graphql', (req, _res, next) => {
    state(req).label = 'POST /graphql';
    next();
  }, asyncHandler(services.graphql));
  routes.all('/graphql', methodNotAllowed('POST'));
  routes.use(contractRoutes(false)); // the Ch 10 unversioned paths: a deprecated alias
  routes.use(opsRoutes());
  routes.all(V0_ROUTES, (req, _res, next) => {
    state(req).label = `${req.method} (delegated to v0)`;
    next();
  }, asyncHandler((req, res) => services.delegateToV0(req, res, new URL(fullUrl(req), 'http://pulsely.invalid'), state(req).requestId)));

  const links: Record<StackLink, RequestHandler | ErrorRequestHandler | ExpressRouter> = {
    requestContext,
    securityHeaders,
    cors: corsLink,
    rateLimit,
    accessLog,
    bodyParser,
    routes,
    notFound,
    errorMapper,
  };
  for (const name of x.order ?? STACK) app.use(links[name]);
  return { app, services };
}

/** For servers: Express's app is a plain (req, res) listener. */
export const asListener = (app: express.Express) => (req: IncomingMessage, res: ServerResponse) => app(req, res);
