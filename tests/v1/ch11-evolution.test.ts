/**
 * Ch 11: evolving the contract without breaking the fleet.
 *   - URI versioning: /v1 is the contract; the Ch 10 unversioned paths are a
 *     deprecated ALIAS (Deprecation / Sunset / Link), counted so the sunset can be
 *     gated on a dashboard, not a date.
 *   - Ex 4, expand/contract: note → noteContent, dual-emitted; reads of the old field
 *     measured; the build fails if it is removed while the metric is non-zero.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import YAML from 'yaml';
import { checkContraction, loadSnapshot, type FieldUsageSnapshot } from '../../labs/tools/contract-guard.js';
import { clientOf, DeprecationTracker, versionAtLeast } from '../../src/v1/deprecations.js';
import { ENCOUNTER, SESSIONS, startV1, type V1Harness } from '../helpers/v1-server.js';

let h: V1Harness;
beforeAll(async () => {
  h = await startV1();
});
afterAll(() => h.close());
const json = { cookie: SESSIONS.reyes, 'content-type': 'application/json' };

describe('URI versioning and the deprecation lifecycle', () => {
  it('/v1 is the contract and carries no deprecation headers', async () => {
    const res = await fetch(`${h.base}/v1/appointment-slots/slot-0001`);
    expect(res.status).toBe(200);
    expect(res.headers.get('deprecation')).toBeNull();
    expect(res.headers.get('sunset')).toBeNull();
  });

  it('the Ch 10 unversioned path still works, and says it is deprecated (RFC 9745 + RFC 8594), with its successor', async () => {
    const res = await fetch(`${h.base}/appointment-slots/slot-0001`);
    expect(res.status).toBe(200);
    expect(res.headers.get('deprecation')).toBe(`@${Date.parse('2026-11-29T00:00:00Z') / 1000}`);
    expect(res.headers.get('sunset')).toBe('Mon, 31 May 2027 23:59:59 GMT');
    expect(res.headers.get('link')).toBe('</v1/appointment-slots/slot-0001>; rel="successor-version", <https://pulsely.example/docs/api/versioning>; rel="deprecation"');
    // …on errors too: a client that only ever sees 404s must still learn the path is going away
    const missing = await fetch(`${h.base}/appointment-slots/slot-9999`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('deprecation')).not.toBeNull();
  });

  it('Location follows the version the request came in on (the alias stays byte-compatible with Ch 10)', async () => {
    const v1 = await fetch(`${h.base}/v1/encounters`, { method: 'POST', headers: json, body: JSON.stringify(ENCOUNTER) });
    expect(v1.headers.get('location')).toMatch(/^\/v1\/encounters\/[0-9a-f-]{36}$/);
    const alias = await fetch(`${h.base}/encounters`, { method: 'POST', headers: json, body: JSON.stringify(ENCOUNTER) });
    expect(alias.headers.get('location')).toMatch(/^\/encounters\/[0-9a-f-]{36}$/);
  });

  it('traffic per version is on /metrics: the sunset gate is unversioned → 0', async () => {
    const before = (await (await fetch(`${h.base}/metrics`)).json()).apiVersions;
    await fetch(`${h.base}/v1/appointment-slots`);
    await fetch(`${h.base}/appointment-slots`);
    await fetch(`${h.base}/appointment-slots`);
    const after = (await (await fetch(`${h.base}/metrics`)).json()).apiVersions;
    expect(after.v1 - before.v1).toBe(1);
    expect(after.unversioned - before.unversioned).toBe(2);
  });

  it('an unknown /v1 path is a 404 problem (it does not fall through to v0 or ops routes)', async () => {
    const res = await fetch(`${h.base}/v1/metrics`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
  });
});

describe('Ex 4: expand/contract, note → noteContent', () => {
  const create = async () => (await (await fetch(`${h.base}/v1/encounters`, { method: 'POST', headers: json, body: JSON.stringify(ENCOUNTER) })).json()).id as string;
  const put = (id: string, ifMatch: string, body: Record<string, unknown>, client?: string) =>
    fetch(`${h.base}/v1/encounters/${id}`, {
      method: 'PUT',
      headers: { ...json, 'if-match': ifMatch, ...(client ? { 'pulsely-client': client } : {}) },
      body: JSON.stringify({ reason: ENCOUNTER.reason, durationMinutes: 20, scheduledFor: ENCOUNTER.scheduledFor, ...body }),
    });

  it('EXPAND: every representation carries both fields, identical', async () => {
    const id = await create();
    expect((await put(id, '"v1"', { noteContent: 'BP 148/92.' })).status).toBe(200);
    const e = await (await fetch(`${h.base}/v1/encounters/${id}`, { headers: json })).json();
    expect(e.note).toBe('BP 148/92.');
    expect(e.noteContent).toBe('BP 148/92.');
  });

  it('input is WIDENED: an old writer sending `note` still works; both together must agree', async () => {
    const id = await create();
    expect((await put(id, '"v1"', { note: 'old client' })).status).toBe(200);
    expect((await put(id, '"v2"', { note: 'same', noteContent: 'same' })).status).toBe(200);
    const clash = await put(id, '"v3"', { note: 'a', noteContent: 'b' });
    expect(clash.status).toBe(422);
    expect((await clash.json()).issues[0]).toMatchObject({ path: 'note' });
    expect((await put(id, '"v3"', {})).status).toBe(422); // neither: the note is still required
  });

  it('the usage metric counts possible readers of `note` (old or unidentified clients) and exact senders', async () => {
    const id = await create();
    const read = (client?: string) => fetch(`${h.base}/v1/encounters/${id}`, { headers: { cookie: SESSIONS.reyes, ...(client ? { 'pulsely-client': client } : {}) } });
    const before = (await (await fetch(`${h.base}/metrics`)).json()).deprecations;
    await read('portal-ios/4.2.0'); // old: renders note.substring(0, 200)
    await read('portal-ios/4.3.0'); // migrated: reads noteContent, not counted
    await read('portal-ios/10.0.0'); // newer than the switch (semver, not string, comparison)
    await read(); // unidentified: counted (conservative)
    await read('portal-ios 4.2'); // malformed: unidentified
    await put(id, '"v1"', { note: 'sent the old name' }, 'clinician-web/2.0.3');
    const after = (await (await fetch(`${h.base}/metrics`)).json()).deprecations;
    const delta = (f: string, k: string) => (after[f].byClient[k] ?? 0) - (before[f]?.byClient[k] ?? 0);
    expect(delta('Encounter.note', 'portal-ios/4.2.0')).toBe(1);
    expect(delta('Encounter.note', 'portal-ios/4.3.0')).toBe(0);
    expect(delta('Encounter.note', 'portal-ios/10.0.0')).toBe(0);
    expect(delta('Encounter.note', '(unidentified)')).toBe(2);
    expect(delta('Encounter.note', 'clinician-web/2.0.3')).toBe(1); // the PUT response carried note too
    expect(delta('ReplaceEncounter.note', 'clinician-web/2.0.3')).toBe(1); // the request SENT note
  });

  it('client identification and semver comparison (unit)', () => {
    expect(clientOf({ 'pulsely-client': 'portal-ios/4.02.0' })).toEqual({ name: 'portal-ios', version: '4.2.0' });
    expect(clientOf({ 'pulsely-client': 'Portal/4.2.0' })).toBeUndefined();
    expect(versionAtLeast('4.10.0', '4.3.0')).toBe(true);
    expect(versionAtLeast('4.2.9', '4.3.0')).toBe(false);
    const t = new DeprecationTracker();
    for (let i = 0; i < 300; i++) t.served('Encounter.note', { name: 'portal-ios', version: `1.0.${i}` });
    expect(Object.keys(t.stats()['Encounter.note']?.byClient ?? {})).toHaveLength(201); // 200 labels + (other): bounded
  });
});

describe('Ex 4: the CONTRACT step is gated by the metric (labs/tools/contract-guard.ts)', () => {
  const spec = () => YAML.parse(fs.readFileSync('api/openapi.yaml', 'utf8'));
  const usage = (uses: number): FieldUsageSnapshot => ({
    exportedAt: '2026-11-29T00:00:00Z',
    source: 'test',
    fields: {
      'Encounter.note': { direction: 'response', replacement: 'noteContent', uses },
      'ReplaceEncounter.note': { direction: 'request', replacement: 'noteContent', uses: 0 },
    },
  });
  const contracted = () => {
    const s = spec();
    delete s.components.schemas.Encounter.properties.note;
    s.components.schemas.Encounter.required = s.components.schemas.Encounter.required.filter((f: string) => f !== 'note');
    return s;
  };

  it('the committed contract and the committed usage snapshot agree (this runs in CI)', () => {
    expect(checkContraction(spec(), loadSnapshot('api/field-usage.json'))).toEqual([]);
    expect(loadSnapshot('api/field-usage.json').fields['Encounter.note']?.uses).toBeGreaterThan(0); // so `note` must stay
  });

  it('removing Encounter.note while the snapshot shows reads FAILS the build', () => {
    const v = checkContraction(contracted(), usage(80));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/^Encounter\.note was REMOVED from the contract while 80 responses still reach possible readers/);
  });

  it('…and is allowed once the metric is zero (the actual contract step)', () => {
    expect(checkContraction(contracted(), usage(0))).toEqual([]);
  });

  it('a field deprecated in the spec without a usage record fails too (you cannot remove what you never measured)', () => {
    const s = spec();
    s.components.schemas.Order.properties.performer.deprecated = true;
    expect(checkContraction(s, usage(80))).toEqual([expect.stringMatching(/^Order\.performer is deprecated but has no usage record/)]);
  });
});
