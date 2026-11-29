/**
 * The persisted-query ALLOWLIST (Ch 12 Ex 2): the operations Pulsely's own
 * clients ship are committed in api/graphql/operations/*.graphql. At boot each is
 * hashed (sha256 of its trimmed text); in production the server executes ONLY
 * those, by hash. A free-form query is refused. So no client can author new
 * server workload, and the only queries that run are ones that were reviewed.
 * (This is not Apollo's "automatic persisted queries", which register on first
 * use: that is a bandwidth optimisation, not an allowlist.)
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sdlPath } from './schema.js';

export interface PersistedOperation {
  name: string;
  text: string;
  sha256: string;
}

export const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

export function loadPersistedOperations(dir = path.join(path.dirname(sdlPath()), 'operations')): Map<string, PersistedOperation> {
  const ops = new Map<string, PersistedOperation>();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.graphql')).sort()) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8').trim();
    const op = { name: path.basename(file, '.graphql'), text, sha256: sha256Hex(text) };
    ops.set(op.sha256, op);
  }
  return ops;
}
