/** Count the contract's operations and documented (operation, status) pairs in api/openapi.yaml. */
import fs from 'node:fs';
import YAML from 'yaml';
const spec = YAML.parse(fs.readFileSync('api/openapi.yaml', 'utf8'));
let ops = 0;
let pairs = 0;
for (const item of Object.values<Record<string, { responses?: Record<string, unknown> }>>(spec.paths)) {
  for (const m of ['get', 'put', 'post', 'delete', 'patch']) {
    const op = item[m];
    if (!op) continue;
    ops++;
    pairs += Object.keys(op.responses ?? {}).length;
  }
}
console.log(`paths=${Object.keys(spec.paths).length} operations=${ops} documented (operation, status) pairs=${pairs}`);
