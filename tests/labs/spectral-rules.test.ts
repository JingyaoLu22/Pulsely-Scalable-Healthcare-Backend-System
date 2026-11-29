/**
 * Ch 10 Ex 1: "run Spectral lint until it's clean". A clean lint only means
 * something if the rules can FAIL: a custom rule whose JSONPath matches nothing
 * is silently green forever. So each Pulsely rule in .spectral.yaml is proven
 * here against a copy of the contract broken in exactly the way the rule forbids.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

interface SpectralResult {
  code: string;
  path: string[];
  severity: number;
}

function lint(file: string): SpectralResult[] {
  const r = spawnSync(path.resolve('node_modules/.bin/spectral'), ['lint', file, '-r', path.resolve('.spectral.yaml'), '-f', 'json', '--quiet'], {
    encoding: 'utf8',
  });
  const out = r.stdout.trim();
  const parsed: unknown = out === '' ? [] : JSON.parse(out.slice(out.indexOf('[')));
  if (!Array.isArray(parsed)) throw new Error(`unexpected spectral output: ${out.slice(0, 300)}`);
  return parsed.filter((x): x is SpectralResult => typeof x === 'object' && x !== null && 'code' in x && 'path' in x);
}

describe('the Spectral ruleset can fail (Ex 1)', () => {
  it('the published contract is clean, and each Pulsely rule fires on its violation', () => {
    expect(lint('api/openapi.yaml')).toEqual([]);

    const doc = YAML.parse(fs.readFileSync('api/openapi.yaml', 'utf8'));
    const reqId = { 'X-Request-Id': { $ref: '#/components/headers/XRequestId' } };
    // 1. an operation that documents no way to fail
    doc.paths['/appointment-slots/{slotId}'].get.responses = { '200': doc.paths['/appointment-slots/{slotId}'].get.responses['200'] };
    // 2. an error smuggled out as plain JSON instead of a problem document
    doc.paths['/claims/{claimId}'].get.responses['404'] = {
      description: 'not found, ad hoc',
      headers: reqId,
      content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' } } } } },
    };
    // 3. a 201 that doesn't say where the new thing lives
    delete doc.paths['/encounters'].post.responses['201'].headers.Location;
    // 4. a response without the correlation id
    delete doc.paths['/patients'].get.responses['200'].headers['X-Request-Id'];
    // 5. a credential in the URL
    doc.paths['/patients'].get.parameters.push({ name: 'access_token', in: 'query', required: false, description: 'nope', schema: { type: 'string' } });
    // 6. (Ch 11) a 429 that doesn't say when to come back
    doc.paths['/orders'].get.responses['429'] = { description: 'slow down, somehow', headers: reqId, content: { 'application/problem+json': { schema: { type: 'object' } } } };

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsely-spectral-')), 'broken.yaml');
    fs.writeFileSync(file, YAML.stringify(doc));
    const hits = lint(file).map((r) => `${r.code} @ ${r.path.slice(0, 4).join('.')}`);
    expect(hits).toEqual(
      expect.arrayContaining([
        'pulsely-operation-has-4xx @ paths./appointment-slots/{slotId}.get.responses',
        'pulsely-errors-are-problem-json @ paths./claims/{claimId}.get.responses',
        'pulsely-created-has-location @ paths./encounters.post.responses',
        'pulsely-every-response-has-request-id @ paths./patients.get.responses',
        'pulsely-no-credentials-in-query @ paths./patients.get.parameters',
        'pulsely-429-has-retry-after @ paths./orders.get.responses',
      ]),
    );
  }, 60_000);
});
