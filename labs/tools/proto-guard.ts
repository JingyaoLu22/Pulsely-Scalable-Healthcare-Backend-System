/**
 * Protobuf WIRE-compatibility guard (Ch 12 Ex 3): `buf breaking`, in miniature.
 *
 * The book's rules, enforced in CI instead of hoped for:
 *   - a field's NUMBER is its wire identity: renumbering or retyping a field is
 *     breaking (an old reader silently decodes garbage);
 *   - a removed field's number AND name must be `reserved`;
 *   - no field may use a reserved number or name;
 *   - an RPC or message may be added, never removed or re-signatured.
 * A RENAME (same number, same type) is wire-compatible and allowed.
 *
 * Why this exists: @grpc/proto-loader (protobufjs) PARSES `reserved` but does
 * not ENFORCE it; a field reusing a reserved number loads without complaint
 * (labs/ch12/protos/reserved-reused). protoc and buf refuse it; this toolchain has
 * neither, so the guard does it.
 *
 *   npx tsx labs/tools/proto-guard.ts check     # proto/ vs proto/baseline.json (CI)
 *   npx tsx labs/tools/proto-guard.ts baseline  # record the published contract (after a release)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';

export interface FieldShape {
  number: number;
  type: string;
  repeated: boolean;
}
export interface MessageShape {
  fields: Record<string, FieldShape>;
  reservedNumbers: Array<[number, number]>;
  reservedNames: string[];
}
export interface ProtoShape {
  messages: Record<string, MessageShape>;
  rpcs: Record<string, { request: string; response: string }>;
}

export function loadShape(file: string, includeDir: string): ProtoShape {
  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => path.join(includeDir, target);
  root.loadSync(file, { keepCase: true }).resolveAll();
  const shape: ProtoShape = { messages: {}, rpcs: {} };
  const visit = (ns: protobuf.NamespaceBase) => {
    for (const obj of ns.nestedArray) {
      if (obj instanceof protobuf.Type) {
        const reserved = obj.reserved ?? [];
        shape.messages[obj.fullName.replace(/^\./, '')] = {
          fields: Object.fromEntries(obj.fieldsArray.map((f) => [f.name, { number: f.id, type: f.type, repeated: f.repeated }])),
          reservedNumbers: reserved.flatMap((r): Array<[number, number]> => (Array.isArray(r) && typeof r[0] === 'number' && typeof r[1] === 'number' ? [[r[0], r[1]]] : [])),
          reservedNames: reserved.filter((r): r is string => typeof r === 'string'),
        };
      }
      if (obj instanceof protobuf.Service)
        for (const m of obj.methodsArray) shape.rpcs[`${obj.fullName.replace(/^\./, '')}/${m.name}`] = { request: m.requestType, response: m.responseType };
      if (obj instanceof protobuf.Namespace) visit(obj);
    }
  };
  visit(root);
  return shape;
}

const isReserved = (m: MessageShape, n: number) => m.reservedNumbers.some(([lo, hi]) => n >= lo && n <= hi);

export interface Finding {
  level: 'breaking' | 'ok';
  message: string;
}

export function compare(baseline: ProtoShape, current: ProtoShape): Finding[] {
  const out: Finding[] = [];
  const breaking = (message: string) => out.push({ level: 'breaking', message });
  for (const [name, cur] of Object.entries(current.messages)) {
    for (const [field, f] of Object.entries(cur.fields)) {
      if (isReserved(cur, f.number)) breaking(`${name}.${field} uses RESERVED number ${f.number}`);
      if (cur.reservedNames.includes(field)) breaking(`${name}.${field} uses a RESERVED name`);
    }
  }
  for (const [name, base] of Object.entries(baseline.messages)) {
    const cur = current.messages[name];
    if (!cur) {
      breaking(`message ${name} was removed`);
      continue;
    }
    for (const [field, b] of Object.entries(base.fields)) {
      const c = cur.fields[field];
      if (c) {
        if (c.number !== b.number) breaking(`${name}.${field} was RENUMBERED ${b.number} → ${c.number}: old readers decode tag ${b.number} as something else`);
        if (c.type !== b.type || c.repeated !== b.repeated) breaking(`${name}.${field} changed type ${b.type} → ${c.type}`);
        continue;
      }
      const same = Object.entries(cur.fields).find(([, x]) => x.number === b.number);
      if (same && same[1].type === b.type && same[1].repeated === b.repeated) out.push({ level: 'ok', message: `${name}.${field} renamed to ${same[0]} (tag ${b.number} unchanged): wire-compatible` });
      else if (same) breaking(`${name}: tag ${b.number} (was ${field}) is REUSED by ${same[0]} with another type`);
      else if (!isReserved(cur, b.number) || !cur.reservedNames.includes(field)) breaking(`${name}.${field} (tag ${b.number}) was removed without reserving its number and name`);
    }
  }
  for (const [rpc, b] of Object.entries(baseline.rpcs)) {
    const c = current.rpcs[rpc];
    if (!c) breaking(`rpc ${rpc} was removed`);
    else if (c.request !== b.request || c.response !== b.response) breaking(`rpc ${rpc} changed its signature`);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd = 'check', includeDir = 'proto'] = process.argv.slice(2);
  const file = 'pulsely/orders/v1/orders.proto';
  const current = loadShape(file, includeDir);
  if (cmd === 'baseline') {
    fs.writeFileSync('proto/baseline.json', `${JSON.stringify(current, null, 2)}\n`);
    console.log('recorded proto/baseline.json');
  } else {
    const baseline: ProtoShape = JSON.parse(fs.readFileSync('proto/baseline.json', 'utf8'));
    const findings = compare(baseline, current);
    for (const f of findings) console.log(`${f.level === 'breaking' ? '✖' : '·'} ${f.message}`);
    const n = findings.filter((f) => f.level === 'breaking').length;
    console.log(n ? `${n} breaking change(s) in ${includeDir}/${file}` : `proto guard: OK (${includeDir}/${file} vs proto/baseline.json)`);
    process.exit(n ? 1 : 0);
  }
}
