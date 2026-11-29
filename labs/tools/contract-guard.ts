/**
 * The CONTRACT-phase guard of expand/contract (Ch 11 Ex 4, ADR-011 c).
 *
 * "Never mutate a published field" as an enforced rule instead of a hope:
 *   1. every property marked `deprecated: true` in api/openapi.yaml must have a
 *      usage record in api/field-usage.json (you can't deprecate what you don't measure);
 *   2. every field in that snapshot that is NO LONGER in the spec (it was removed:
 *      the contract step) must show ZERO uses, or the build fails.
 *
 * api/field-usage.json is exported from production's /metrics.deprecations
 * (labs/ch11/export-field-usage.ts, here from a simulated client fleet).
 *
 *   npx tsx labs/tools/contract-guard.ts [api/openapi.yaml] [api/field-usage.json]
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

export interface FieldUsageSnapshot {
  exportedAt: string;
  source: string;
  fields: Record<string, { direction: 'response' | 'request'; replacement: string; uses: number }>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `Schema.property` for every property of a components schema. */
export function specFields(spec: unknown): Map<string, { deprecated: boolean }> {
  const out = new Map<string, { deprecated: boolean }>();
  const schemas = isObj(spec) && isObj(spec.components) && isObj(spec.components.schemas) ? spec.components.schemas : {};
  for (const [name, schema] of Object.entries(schemas)) {
    const props = isObj(schema) && isObj(schema.properties) ? schema.properties : {};
    for (const [prop, def] of Object.entries(props)) out.set(`${name}.${prop}`, { deprecated: isObj(def) && def.deprecated === true });
  }
  return out;
}

export function checkContraction(spec: unknown, usage: FieldUsageSnapshot): string[] {
  const fields = specFields(spec);
  const violations: string[] = [];
  for (const [field, { deprecated }] of fields) {
    if (deprecated && !(field in usage.fields)) violations.push(`${field} is deprecated but has no usage record in the snapshot: measure it before you can ever remove it`);
  }
  for (const [field, u] of Object.entries(usage.fields)) {
    if (!fields.has(field) && u.uses > 0)
      violations.push(`${field} was REMOVED from the contract while ${u.uses} ${u.direction === 'request' ? 'requests still send it' : 'responses still reach possible readers'} (snapshot ${usage.exportedAt}); restore it until the metric is zero`);
  }
  return violations;
}

export function loadSnapshot(file: string): FieldUsageSnapshot {
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isObj(raw) || typeof raw.exportedAt !== 'string' || typeof raw.source !== 'string' || !isObj(raw.fields)) throw new Error(`${file}: not a field-usage snapshot`);
  const fields: FieldUsageSnapshot['fields'] = {};
  for (const [k, v] of Object.entries(raw.fields)) {
    if (!isObj(v) || (v.direction !== 'response' && v.direction !== 'request') || typeof v.replacement !== 'string' || typeof v.uses !== 'number')
      throw new Error(`${file}: bad entry ${k}`);
    fields[k] = { direction: v.direction, replacement: v.replacement, uses: v.uses };
  }
  return { exportedAt: raw.exportedAt, source: raw.source, fields };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [specFile = 'api/openapi.yaml', usageFile = 'api/field-usage.json'] = process.argv.slice(2);
  const violations = checkContraction(YAML.parse(fs.readFileSync(specFile, 'utf8')), loadSnapshot(usageFile));
  for (const v of violations) console.error(`✖ ${v}`);
  console.log(violations.length ? `${violations.length} contract violation(s)` : `contract guard: OK (${specFile} vs ${usageFile})`);
  process.exit(violations.length ? 1 : 0);
}
