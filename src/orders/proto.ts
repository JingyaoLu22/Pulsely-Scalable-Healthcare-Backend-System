/**
 * Loading the orders contract at runtime (Ch 12). @grpc/proto-loader parses the
 * .proto into a package definition; grpc-js turns it into client and server
 * constructors. The OPTIONS here are the codegen's options too
 * (labs/tools/gen-proto.ts imports them), so the generated types in
 * src/generated describe exactly what this decoder produces.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import type { ProtoGrpcType } from '../generated/orders.js';

export const ORDERS_PROTO = 'pulsely/orders/v1/orders.proto';

/** camelCase fields, no defaults (an unset field stays ABSENT), empty repeated fields as []. */
export const LOADER_OPTIONS = { keepCase: false, longs: String, enums: String, defaults: false, arrays: true, oneofs: false } as const;

/** proto/ from the repo root (tsx), from dist/ (compiled), or the CWD. */
export function protoDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const found = [path.resolve(process.cwd(), 'proto'), path.resolve(here, '../../proto'), path.resolve(here, '../../../proto')].find((d) => fs.existsSync(path.join(d, ORDERS_PROTO)));
  if (!found) throw new Error(`cannot find proto/${ORDERS_PROTO}`);
  return found;
}

export function loadOrdersProto(file = ORDERS_PROTO, includeDir = protoDir()): ProtoGrpcType {
  const definition = protoLoader.loadSync(file, { ...LOADER_OPTIONS, includeDirs: [includeDir] });
  // boundary-ok: grpc-js returns an untyped GrpcObject; ProtoGrpcType was generated from THIS file with THESE options (the codegen-drift test re-checks)
  return grpc.loadPackageDefinition(definition) as unknown as ProtoGrpcType;
}
