/**
 * Ch 12 Ex 3: "renumber the value_num tag and watch an old client read corruption
 * with no error. Fix it by restoring the tag and marking the removed one reserved."
 *
 *   npx tsx labs/ch12/renumber-drill.ts
 *
 * 1. END TO END over gRPC: the orders service deploys a "tidy-up" (reference_high
 *    moved to tag 3, value_num to 10). v1's client still has the published contract.
 * 2. RENAME vs RENUMBER at the wire: protobufjs encode with one .proto, decode with another.
 * 3. The fix and its guard: restore the tags; `reserved` what you remove; the CI
 *    guard (labs/tools/proto-guard.ts) because the runtime loader does not enforce `reserved`.
 */
import path from 'node:path';
import protobuf from 'protobufjs';
import { loadOrdersProto, ORDERS_PROTO } from '../../src/orders/proto.js';
import { startOrdersServer } from '../../src/orders/server.js';
import { seedOrders } from '../../src/v1/domain/orders.js';
import { LabOrderNode } from '../../src/v1/graphql/schema.js';
import { createGrpcOrdersClient } from '../../src/v1/orders-client.js';
import { compare, loadShape, type ProtoShape } from '../tools/proto-guard.js';
import fs from 'node:fs';

const hba1c = seedOrders().find((o) => o.code === '4548-4' && o.result && o.result.valueNum > o.result.referenceHigh);
if (!hba1c?.result) throw new Error('no high HbA1c in the seed');
const truth = hba1c.result;
const show = (label: string, n: LabOrderNode) =>
  console.log(`  ${label.padEnd(34)} value ${String(n.result?.valueNum).padStart(4)} ${n.result?.unit}  ref ≤ ${String(n.result?.referenceHigh).padStart(4)}  flag ${n.result?.flag}`);

console.log(`renumber drill · ${hba1c.display} for ${hba1c.patientId} (synthetic) · node ${process.version}\n`);
console.log('1. end to end over gRPC (server contract → client contract)');
console.log(`  ${'TRUTH (the orders service store)'.padEnd(34)} value ${String(truth.valueNum).padStart(4)} ${truth.unit}  ref ≤ ${String(truth.referenceHigh).padStart(4)}  flag ${truth.valueNum > truth.referenceHigh ? 'H' : 'N'}`);
for (const [label, protoDir] of [
  ['published → published', undefined],
  ['RENUMBERED → published (old client)', path.resolve('labs/ch12/protos/renumbered')],
] as const) {
  const server = await startOrdersServer({ host: '127.0.0.1', port: 0, ...(protoDir ? { protoDir } : {}) });
  const client = createGrpcOrdersClient(`127.0.0.1:${server.port}`);
  try {
    const wire = await client.getOrder(hba1c.id);
    if (!wire) throw new Error('not found');
    show(label, new LabOrderNode(wire)); // no exception anywhere: the decoder is happy
  } finally {
    client.close();
    await server.close();
  }
}

console.log('\n2. at the wire: encode with one .proto, decode with the published one');
const load = (dir: string) => {
  const root = new protobuf.Root();
  root.resolvePath = (_o, t) => path.join(dir, t);
  return root.loadSync(ORDERS_PROTO).lookupType('pulsely.orders.v1.Order');
};
const published = load('proto');
for (const [label, dir, field] of [
  ['RENAMED value_num → result_value (tag 3 kept)', 'labs/ch12/protos/renamed', 'resultValue'],
  ['RENUMBERED value_num 3 → 10, reference_high 10 → 3', 'labs/ch12/protos/renumbered', 'valueNum'],
] as const) {
  const type = load(dir);
  // protobufjs objects use camelCase names (fromObject silently IGNORES unknown keys: another quiet failure mode)
  const bytes = type.encode(type.fromObject({ [field]: truth.valueNum, referenceHigh: truth.referenceHigh })).finish();
  const decoded = published.toObject(published.decode(bytes));
  console.log(`  ${label.padEnd(50)} bytes ${Buffer.from(bytes).toString('hex')}  → published reads valueNum=${decoded.valueNum} referenceHigh=${decoded.referenceHigh}`);
}

console.log('\n3. the fix: keep tags forever, reserve what you remove, and guard it in CI');
try {
  loadOrdersProto(ORDERS_PROTO, path.resolve('labs/ch12/protos/reserved-reused'));
  console.log('  @grpc/proto-loader loads a proto that REUSES reserved tag 12: no error (it parses `reserved`, it does not enforce it)');
} catch (err) {
  console.log(`  proto-loader refused the reserved reuse: ${err instanceof Error ? err.message : String(err)}`);
}
const baseline: ProtoShape = JSON.parse(fs.readFileSync('proto/baseline.json', 'utf8'));
for (const dir of ['proto', 'labs/ch12/protos/renamed', 'labs/ch12/protos/renumbered', 'labs/ch12/protos/reserved-reused']) {
  const findings = compare(baseline, loadShape(ORDERS_PROTO, dir));
  const broken = findings.filter((f) => f.level === 'breaking');
  console.log(`  proto-guard ${dir.padEnd(32)} ${broken.length ? `✖ ${broken.map((f) => f.message).join(' | ')}` : `OK${findings.length ? ` (${findings.map((f) => f.message).join('; ')})` : ''}`}`);
}
