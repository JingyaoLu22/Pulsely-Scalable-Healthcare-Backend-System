/**
 * POST /graphql (Ch 12, ADR-012a): the client-shaped read surface for
 * aggregation-heavy screens. The order of checks IS the defense: every step
 * before execution is cheap and bounded.
 *
 *   1. authenticate                     401 / 403 (partners)          problem+json (HTTP-level)
 *   2. charge 1 token                   429                           problem+json
 *   3. read + parse the request         413 / 415 / 400
 *   4. persisted operation?             production: hash only         GraphQL errors, 400
 *   5. parse (token cap) + validate     no introspection in production
 *   6. measure depth + complexity       refuse BEFORE any resolver runs
 *   7. charge by complexity             429 (cost is work, ADR-011 b)
 *   8. execute, request-scoped loaders  200, partial data + masked errors
 *
 * Errors in resolvers are masked like Ch 10's chokepoint: a ProblemError keeps
 * its detail and becomes extensions.code; anything else is "internal error" to
 * the client and a stack in the log under the request id.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { execute, GraphQLError, NoSchemaIntrospectionCustomRule, OperationTypeNode, parse, specifiedRules, validate, Kind, type DocumentNode, type GraphQLSchema } from 'graphql';
import { z } from 'zod';
import { errorStack } from '../../lib/errors.js';
import { ProblemError } from '../../lib/problem.js';
import { requireActor } from '../actor.js';
import { readJson } from '../boundary.js';
import type { EncounterStore } from '../../modules/encounters/encounter-store.js';
import type { PatientDirectory } from '../../modules/patients/patient-directory.js';
import { currentContext } from '../context.js';
import { readBody, sendJson } from '../http.js';
import type { OrdersClient } from '../orders-client.js';
import { BackendLog, encounterRepo, ordersGateway, patientRepo } from './backend.js';
import { measure } from './limits.js';
import { loadPersistedOperations } from './persisted.js';
import { buildPulselySchema, GraphqlRequestContext, loadersFor, type LoaderMode } from './schema.js';

export interface GraphqlOptions {
  /** production: registered operations only, no introspection. development: free-form queries allowed (limits still apply). */
  mode: 'development' | 'production';
  /** LAB: 'request' (correct), 'none' (the N+1), 'singleton' (the cross-request leak). */
  loaders: LoaderMode;
  maxDepth?: number;
  maxComplexity?: number;
}

export interface GraphqlDeps {
  /** Ch 19: the ports (the same instances the REST use cases get), not the stores behind them */
  patients: PatientDirectory;
  encounters: EncounterStore;
  orders: OrdersClient | undefined;
  maxBodyBytes: number;
  /** Spend `tokens` from the caller's read budget, or throw a 429 (the Ch 11 limiter). */
  charge: (req: IncomingMessage, res: ServerResponse, tokens: number) => void;
  log: (line: string) => void;
}

/** A GraphQL request body. Tolerant (unknown keys are ignored): it is a protocol envelope, not a record we persist. */
const GraphqlRequest = z.object({
  query: z.string().max(20_000).optional(),
  operationName: z.string().max(100).nullish(),
  variables: z.record(z.string(), z.unknown()).nullish(),
  extensions: z
    .object({ persistedQuery: z.object({ version: z.literal(1), sha256Hash: z.string().regex(/^[0-9a-f]{64}$/) }).optional() })
    .nullish(),
});

/** A request-level failure: nothing executed. GraphQL-over-HTTP shape `{ errors }`, status 400. */
class GraphqlRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const COMPLEXITY_PER_TOKEN = 50;
const CODE = (type: string) => type.replace(/-/g, '_').toUpperCase(); // problem type → extensions.code

export function createGraphqlHandler(d: GraphqlDeps, o: GraphqlOptions) {
  const schema: GraphQLSchema = buildPulselySchema();
  const persisted = loadPersistedOperations();
  const rules = o.mode === 'production' ? [...specifiedRules, NoSchemaIntrospectionCustomRule] : specifiedRules;
  const maxDepth = o.maxDepth ?? 6;
  const maxComplexity = o.maxComplexity ?? 1000;

  const contentType = (req: IncomingMessage) => ((req.headers.accept ?? '').includes('application/graphql-response+json') ? 'application/graphql-response+json' : 'application/json');
  const respond = (req: IncomingMessage, res: ServerResponse, status: number, body: unknown) =>
    sendJson(res, status, body, { 'Content-Type': contentType(req), 'Cache-Control': 'no-store' }); // PHI, like every chart read

  function maskError(err: GraphQLError): Record<string, unknown> {
    const base = { message: err.message, ...(err.locations ? { locations: err.locations } : {}), ...(err.path ? { path: err.path } : {}) };
    const orig = err.originalError;
    if (orig instanceof ProblemError) return { ...base, extensions: { code: CODE(orig.type), status: orig.status } };
    if (orig && !(orig instanceof GraphQLError)) {
      d.log(`[graphql-error] ${currentContext()?.requestId ?? ''} ${errorStack(orig)}`); // details to the LOG…
      return { message: 'internal error', ...(err.path ? { path: err.path } : {}), extensions: { code: 'INTERNAL' } }; // …never to the client
    }
    return { ...base, extensions: { code: 'GRAPHQL_EXECUTION_FAILED' } };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const actor = requireActor(req);
    d.charge(req, res, 1); // the entry fee: a query that fails to parse still costs its sender
    const raw = GraphqlRequest.safeParse(readJson(req.headers, await readBody(req, d.maxBodyBytes)));
    if (!raw.success) throw new GraphqlRequestError('BAD_REQUEST', 'expected { query | extensions.persistedQuery, variables?, operationName? }');
    const body = raw.data;

    let text: string;
    const hash = body.extensions?.persistedQuery?.sha256Hash;
    if (hash) {
      const op = persisted.get(hash);
      if (!op) throw new GraphqlRequestError('PERSISTED_QUERY_NOT_FOUND', 'no registered operation has this hash');
      if (body.query !== undefined && body.query.trim() !== op.text) throw new GraphqlRequestError('PERSISTED_QUERY_MISMATCH', 'query text does not match the hash');
      text = op.text;
    } else if (body.query !== undefined) {
      if (o.mode === 'production') throw new GraphqlRequestError('PERSISTED_QUERY_REQUIRED', 'only registered operations run here: send extensions.persistedQuery.sha256Hash');
      text = body.query;
    } else {
      throw new GraphqlRequestError('BAD_REQUEST', 'send a query, or a persisted query hash');
    }

    let doc: DocumentNode;
    try {
      doc = parse(text, { maxTokens: 2_000 }); // the parser itself is bounded: a huge query is refused while tokenizing
    } catch (err) {
      throw new GraphqlRequestError('GRAPHQL_PARSE_FAILED', err instanceof GraphQLError ? err.message : 'unparseable query');
    }
    const invalid = validate(schema, doc, rules);
    if (invalid.length > 0) throw new GraphqlRequestError('GRAPHQL_VALIDATION_FAILED', invalid.map((e) => e.message).join('; '));
    const op = doc.definitions.find((def) => def.kind === Kind.OPERATION_DEFINITION && (!body.operationName || def.name?.value === body.operationName));
    if (op?.kind === Kind.OPERATION_DEFINITION && op.operation !== OperationTypeNode.QUERY)
      throw new GraphqlRequestError('OPERATION_NOT_SUPPORTED', 'this endpoint serves queries only');

    const variables = body.variables ?? {};
    const work = measure(schema, doc, body.operationName ?? undefined, variables);
    if (work.depth > maxDepth) throw new GraphqlRequestError('QUERY_TOO_DEEP', `depth ${work.depth} exceeds ${maxDepth}`);
    if (work.complexity > maxComplexity) throw new GraphqlRequestError('QUERY_TOO_COMPLEX', `complexity ${work.complexity} exceeds ${maxComplexity}`);
    const tokens = Math.max(1, Math.ceil(work.complexity / COMPLEXITY_PER_TOKEN));
    if (tokens > 1) d.charge(req, res, tokens - 1);

    const log = new BackendLog();
    const repos = { patients: patientRepo(d.patients, log), encounters: encounterRepo(d.encounters, log), orders: d.orders ? ordersGateway(d.orders, log) : undefined };
    const context = new GraphqlRequestContext(actor, log, repos, loadersFor(o.loaders, actor, repos));
    const result = await execute({ schema, document: doc, contextValue: context, variableValues: variables, operationName: body.operationName ?? null });
    // the query log itself only in development: it describes our internals (table names, call shapes)
    const extensions = { cost: { ...work, tokens }, backend: { db: log.db, rpc: log.rpc, ...(o.mode === 'development' ? { log: log.lines } : {}) } };
    if (!('data' in result) || result.data === undefined) {
      // nothing executed (e.g. variables that don't coerce): a request error
      return respond(req, res, 400, { errors: (result.errors ?? []).map(maskError), extensions });
    }
    respond(req, res, 200, { data: result.data, ...(result.errors?.length ? { errors: result.errors.map(maskError) } : {}), extensions });
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await handle(req, res);
    } catch (err) {
      if (!(err instanceof GraphqlRequestError)) throw err; // HTTP-level (401, 429, 413…): the shared problem+json chokepoint
      respond(req, res, 400, { errors: [{ message: err.message, extensions: { code: err.code } }] });
    }
  };
}
