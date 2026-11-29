/**
 * Ch 10 Ex 1 drill (extended in Ch 11): write a copy of api/openapi.yaml broken in the
 * six ways the Pulsely Spectral rules forbid, so `spectral lint` can be SEEN to fail.
 * (tests/labs/spectral-rules.test.ts asserts the same thing in CI.)
 *
 *   npx tsx labs/ch10/break-spec.ts /tmp/broken.yaml && npx spectral lint /tmp/broken.yaml -r .spectral.yaml
 */
import fs from 'node:fs';
import YAML from 'yaml';

const out = process.argv[2];
if (!out) throw new Error('usage: break-spec.ts <output.yaml>');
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
// 6. (Ch 11) a 429 with no Retry-After
doc.paths['/orders'].get.responses['429'] = { description: 'slow down, somehow', headers: reqId, content: { 'application/problem+json': { schema: { type: 'object' } } } };
fs.writeFileSync(out, YAML.stringify(doc));
