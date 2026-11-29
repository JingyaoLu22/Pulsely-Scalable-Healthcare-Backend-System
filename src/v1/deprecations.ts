/**
 * Deprecated-field usage: the METRIC that gates the CONTRACT step of
 * expand/contract (Ch 11 §5, Ex 4; ADR-011 c). "The removal gate is a metric, not a date."
 *
 * Two directions, two kinds of evidence:
 *   - a deprecated REQUEST field (old clients still SEND `note`) is directly
 *     observable: every request that uses it is counted, exactly;
 *   - a deprecated RESPONSE field (old clients still READ `note`) is not: a server
 *     can't see which fields a client reads. So the book's fallback is used:
 *     version analytics. Clients identify themselves
 * (`Pulsely-Client: portal-ios/4.2.0`), and this registry records the release
 * in which each known client switched to the replacement. Every response that
 * carries the deprecated field to a client NOT known to have migrated counts as
 * a potential read. Unidentified clients count too: conservative on purpose,
 * because an unknown reader is exactly the patient on an old app who would see a
 * blank visit summary.
 *
 * The counts are exported (labs/ch11/export-field-usage.ts) into api/field-usage.json,
 * and labs/tools/contract-guard.ts fails the build if a deprecated field is
 * removed from the contract while that snapshot shows reads.
 */
import type { IncomingHttpHeaders } from 'node:http';

export interface DeprecatedField {
  /** `Schema.property` in api/openapi.yaml components */
  direction: 'response' | 'request';
  replacement: string;
  deprecatedOn: string;
  /** RESPONSE fields: client name → first version that reads the replacement instead */
  migratedIn: Readonly<Record<string, string>>;
}

export const DEPRECATED_FIELDS = {
  'Encounter.note': {
    direction: 'response',
    replacement: 'noteContent',
    deprecatedOn: '2026-11-29',
    migratedIn: { 'portal-ios': '4.3.0', 'portal-android': '4.3.0', 'clinician-web': '2.1.0' },
  },
  'ReplaceEncounter.note': {
    direction: 'request',
    replacement: 'noteContent',
    deprecatedOn: '2026-11-29',
    migratedIn: {},
  },
} as const satisfies Record<string, DeprecatedField>;
export type DeprecatedFieldName = keyof typeof DEPRECATED_FIELDS;

export interface ClientId {
  name: string;
  version: string;
}

const CLIENT = /^([a-z][a-z0-9-]{0,31})\/(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

/** `Pulsely-Client: portal-ios/4.2.0` → { name, version }, or undefined (absent or malformed: an unidentified client). */
export function clientOf(headers: IncomingHttpHeaders): ClientId | undefined {
  const raw = headers['pulsely-client'];
  const m = typeof raw === 'string' ? CLIENT.exec(raw.trim()) : null;
  return m ? { name: m[1] ?? '', version: `${Number(m[2])}.${Number(m[3])}.${Number(m[4])}` } : undefined;
}

const parts = (v: string) => v.split('.').map(Number);
export function versionAtLeast(v: string, min: string): boolean {
  const [a, b] = [parts(v), parts(min)];
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

export interface FieldUsage {
  direction: 'response' | 'request';
  replacement: string;
  deprecatedOn: string;
  /** Responses that carried it to a possible reader, or requests that sent it. */
  uses: number;
  byClient: Record<string, number>;
}

export class DeprecationTracker {
  private readonly counts = new Map<string, Map<string, number>>(); // field → client label → responses

  /** A response carrying `field` was served to `client`: count it unless that client is known to read the replacement. */
  served(field: DeprecatedFieldName, client: ClientId | undefined): void {
    const migratedIn: Readonly<Record<string, string | undefined>> = DEPRECATED_FIELDS[field].migratedIn;
    const since = client ? migratedIn[client.name] : undefined;
    if (client && since !== undefined && versionAtLeast(client.version, since)) return;
    this.count(field, client);
  }

  /** A request SENT the deprecated `field`: an exact, observed use. */
  received(field: DeprecatedFieldName, client: ClientId | undefined): void {
    this.count(field, client);
  }

  private count(field: DeprecatedFieldName, client: ClientId | undefined): void {
    let byClient = this.counts.get(field);
    if (!byClient) this.counts.set(field, (byClient = new Map()));
    // bounded label set: a client can't mint unlimited series by inventing versions
    const label = client ? `${client.name}/${client.version}` : '(unidentified)';
    const key = byClient.has(label) || byClient.size < 200 ? label : '(other)';
    byClient.set(key, (byClient.get(key) ?? 0) + 1);
  }

  stats(): Record<string, FieldUsage> {
    const out: Record<string, FieldUsage> = {};
    for (const [field, def] of Object.entries(DEPRECATED_FIELDS)) {
      const byClient = Object.fromEntries(this.counts.get(field) ?? []);
      out[field] = { direction: def.direction, replacement: def.replacement, deprecatedOn: def.deprecatedOn, uses: Object.values(byClient).reduce((a, b) => a + b, 0), byClient };
    }
    return out;
  }
}
