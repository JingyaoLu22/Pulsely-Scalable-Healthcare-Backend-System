/**
 * The PIPE slot (Ch 14 §4): validate and transform the handler's arguments. These
 * run AFTER the guards, so an unauthenticated request never has its body read at
 * all (stronger than Ch 13's stack, which buffered the capped body before auth).
 *
 * Why not Nest's global ValidationPipe + class-validator DTOs (the book's choice):
 * (1) Pulsely's schemas are zod since Ch 9 (ADR-009): one source of truth for the
 *     server, the OpenAPI conformance test and the node/Express transports;
 * (2) a global pipe finds a parameter's DTO through `design:paramtypes`, which this
 *     toolchain deliberately does not emit (tsx/esbuild can't; labs/ch14/erasure-drill.ts).
 * So each parameter names its schema explicitly. `z.strictObject` gives
 * forbidNonWhitelisted (unknown fields → 422) and zod's output gives transform.
 */
import type { IncomingMessage } from 'node:http';
import { createParamDecorator, Inject, Injectable, type ExecutionContext, type PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { parseJsonBody, parseQuery, readJson } from '../../v1/boundary.js';
import { readBody } from '../../v1/http.js';
import { fullUrl } from '../../v1/resources.js';
import { OPTIONS } from '../tokens.js';
import type { NormalisedOptions } from '../core.module.js';

/** A schema, or one chosen from the runtime options (e.g. the Ch 9 lab reason gate). */
export type SchemaSpec = z.ZodType | ((o: NormalisedOptions) => z.ZodType);
interface PipeInput {
  req: IncomingMessage;
  schema: SchemaSpec | undefined;
}
const isPipeInput = (v: unknown): v is PipeInput => typeof v === 'object' && v !== null && 'req' in v && 'schema' in v;
/**
 * The schema travels WRAPPED, under a key that is NOT `schema` (both found the hard way):
 *  - a bare decorator argument with a `.transform` method is taken for a PIPE, and
 *    every zod schema has one (the schema was being run as a pipe);
 *  - Nest 12 reads `{ schema }` as parameter OPTIONS for its StandardSchemaValidationPipe
 *    (zod 4 is a Standard Schema), so the data never reached the factory.
 */
const RequestAnd = createParamDecorator((data: { spec: SchemaSpec | undefined }, ctx: ExecutionContext): PipeInput => ({ req: ctx.switchToHttp().getRequest<IncomingMessage>(), schema: data.spec }));
const input = (v: unknown): PipeInput => {
  if (!isPipeInput(v)) throw new TypeError('a Pulsely pipe was applied to something other than its own parameter decorator');
  return v;
};

/** The query string against a STRICT schema: an unknown or malformed parameter is a 400 with field issues. */
@Injectable()
export class QueryPipe implements PipeTransform {
  transform(v: unknown): unknown {
    const { req, schema } = input(v);
    if (!schema || typeof schema === 'function') return {};
    return parseQuery(schema, Object.fromEntries(new URL(fullUrl(req), 'http://pulsely.invalid').searchParams));
  }
}

/** The body: read (capped, 413), media type (415), JSON (400), schema (422). Returns the parsed value. */
@Injectable()
export class JsonBodyPipe implements PipeTransform {
  constructor(@Inject(OPTIONS) private readonly o: NormalisedOptions) {}
  async transform(v: unknown): Promise<unknown> {
    const { req, schema } = input(v);
    const body = await readBody(req, this.o.maxBodyBytes);
    if (!schema) return readJson(req.headers, body);
    return parseJsonBody(req.headers, body, typeof schema === 'function' ? schema(this.o) : schema);
  }
}

/** The RAW bytes, capped (the webhook verifies its HMAC over exactly these; nothing is parsed first). */
@Injectable()
export class RawBodyPipe implements PipeTransform {
  constructor(@Inject(OPTIONS) private readonly o: NormalisedOptions) {}
  transform(v: unknown): Promise<Buffer> {
    return readBody(input(v).req, this.o.maxBodyBytes);
  }
}

/** `@ValidQuery(schema) q`: the parsed query (the schema's output type is the parameter's type). */
export const ValidQuery = (schema: z.ZodType) => RequestAnd({ spec: schema }, QueryPipe);
/** `@JsonBody(schema) body`: the parsed, validated body. `@JsonBody() raw`: the parsed JSON, unvalidated. */
export const JsonBody = (schema?: SchemaSpec) => RequestAnd({ spec: schema }, JsonBodyPipe);
/** `@RawBody() bytes`: the capped raw body. */
export const RawBody = () => RequestAnd({ spec: undefined }, RawBodyPipe);
