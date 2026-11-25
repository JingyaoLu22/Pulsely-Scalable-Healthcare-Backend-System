/**
 * Ch 8 Exercise 3: the THREE-SNAPSHOT technique, as a script (what the Chrome
 * DevTools Memory panel's "Comparison" + "Retainers" views do, made reproducible).
 *
 *   node --max-old-space-size=8192 dist/labs/ch08/heap-diff.js s1.heapsnapshot s2.heapsnapshot s3.heapsnapshot
 *
 * 1. V8 gives every heap object an id that is STABLE across snapshots of the
 *    same process. Objects first seen in snapshot 2 (not in 1) that are STILL
 *    alive in snapshot 3 survived two GCs and a whole extra round of work:
 *    leak suspects. Snapshot 1 is the baseline that filters out start-up and JIT noise.
 * 2. Group the suspects by constructor (DevTools' "Constructor" column).
 * 3. For a sample suspect, walk the SHORTEST retainer path from the GC roots
 *    (non-weak edges): the chain of references that keeps it alive.
 * 4. For every node on that path, compute its RETAINED size = bytes that become
 *    unreachable if that node alone is removed (i.e. what it dominates). The
 *    node whose retained size ≈ the suspects' total is the leak's dominator.
 *
 * Output never prints string CONTENTS (a real snapshot holds PHI): only
 * constructor names, edge names (variable/property names) and sizes.
 */
import fs from 'node:fs';
import path from 'node:path';

interface Snapshot {
  file: string;
  NF: number;
  EF: number;
  nodes: number[];
  edges: number[];
  strings: string[];
  nodeTypes: string[];
  edgeTypes: string[];
  f: { type: number; name: number; id: number; size: number; edgeCount: number };
  e: { type: number; name: number; to: number };
  firstEdge: Uint32Array; // node ordinal → index into edges
  count: number;
}

function load(file: string): Snapshot {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    snapshot: { meta: { node_fields: string[]; node_types: [string[]]; edge_fields: string[]; edge_types: [string[]] } };
    nodes: number[];
    edges: number[];
    strings: string[];
  };
  const m = raw.snapshot.meta;
  const NF = m.node_fields.length;
  const EF = m.edge_fields.length;
  const f = {
    type: m.node_fields.indexOf('type'),
    name: m.node_fields.indexOf('name'),
    id: m.node_fields.indexOf('id'),
    size: m.node_fields.indexOf('self_size'),
    edgeCount: m.node_fields.indexOf('edge_count'),
  };
  const e = { type: m.edge_fields.indexOf('type'), name: m.edge_fields.indexOf('name_or_index'), to: m.edge_fields.indexOf('to_node') };
  const count = raw.nodes.length / NF;
  const firstEdge = new Uint32Array(count + 1);
  for (let i = 0, acc = 0; i < count; i++) {
    firstEdge[i] = acc;
    acc += raw.nodes[i * NF + f.edgeCount]! * EF;
    firstEdge[i + 1] = acc;
  }
  return { file, NF, EF, nodes: raw.nodes, edges: raw.edges, strings: raw.strings, nodeTypes: m.node_types[0], edgeTypes: m.edge_types[0], f, e, firstEdge, count };
}

const typeOf = (s: Snapshot, n: number) => s.nodeTypes[s.nodes[n * s.NF + s.f.type]!]!;
const idOf = (s: Snapshot, n: number) => s.nodes[n * s.NF + s.f.id]!;
const sizeOf = (s: Snapshot, n: number) => s.nodes[n * s.NF + s.f.size]!;
const STRINGISH = new Set(['string', 'concatenated string', 'sliced string', 'number', 'bigint']);
/** A safe label: never a string's contents. */
function nameOf(s: Snapshot, n: number): string {
  const t = typeOf(s, n);
  if (STRINGISH.has(t)) return `(${t})`;
  const name = s.strings[s.nodes[n * s.NF + s.f.name]!]!;
  return name.length > 60 ? `${name.slice(0, 57)}...` : name;
}
const label = (s: Snapshot, n: number) => `${nameOf(s, n)} [${typeOf(s, n)}] @${idOf(s, n)}`;
function edgeName(s: Snapshot, ei: number): string {
  const t = s.edgeTypes[s.edges[ei + s.e.type]!]!;
  const v = s.edges[ei + s.e.name]!;
  return t === 'element' || t === 'hidden' ? `${t}[${v}]` : `${t} "${s.strings[v]}"`;
}

/** BFS over non-weak edges from the root (ordinal 0); `blocked` is treated as absent. */
function reach(s: Snapshot, blocked = -1, wantParents = false) {
  const seen = new Uint8Array(s.count);
  const parentEdge = wantParents ? new Int32Array(s.count).fill(-1) : undefined;
  const parentNode = wantParents ? new Int32Array(s.count).fill(-1) : undefined;
  const queue = new Uint32Array(s.count);
  let head = 0;
  let tail = 0;
  const weak = s.edgeTypes.indexOf('weak');
  seen[0] = 1;
  queue[tail++] = 0;
  let bytes = 0;
  while (head < tail) {
    const n = queue[head++]!;
    bytes += sizeOf(s, n);
    for (let ei = s.firstEdge[n]!; ei < s.firstEdge[n + 1]!; ei += s.EF) {
      if (s.edges[ei + s.e.type] === weak) continue;
      const to = s.edges[ei + s.e.to]! / s.NF;
      if (seen[to] || to === blocked) continue;
      seen[to] = 1;
      if (parentEdge) {
        parentEdge[to] = ei;
        parentNode![to] = n;
      }
      queue[tail++] = to;
    }
  }
  return { seen, bytes, parentEdge, parentNode };
}

const kb = (b: number) => `${(b / 1024).toFixed(0).padStart(8)} KB`;

const [f1, f2, f3] = process.argv.slice(2);
if (!f1 || !f2 || !f3) throw new Error('usage: heap-diff s1 s2 s3');

const totals: string[] = [];
const ids1 = new Set<number>();
const ids2 = new Set<number>();
for (const [i, file] of [f1, f2].entries()) {
  const s = load(file);
  let bytes = 0;
  for (let n = 0; n < s.count; n++) {
    (i === 0 ? ids1 : ids2).add(idOf(s, n));
    bytes += sizeOf(s, n);
  }
  totals.push(`snapshot ${i + 1}: ${String(s.count).padStart(9)} nodes, self sizes total ${kb(bytes)}  (${path.basename(file)})`);
}
const s3 = load(f3);
let bytes3 = 0;
for (let n = 0; n < s3.count; n++) bytes3 += sizeOf(s3, n);
totals.push(`snapshot 3: ${String(s3.count).padStart(9)} nodes, self sizes total ${kb(bytes3)}  (${path.basename(f3)})`);
console.log('== what the JS heap view sees (sum of self sizes in each snapshot)');
for (const t of totals) console.log(`  ${t}`);

// survivors: born between 1 and 2, still alive in 3
const groups = new Map<string, { count: number; bytes: number; sample: number }>();
const isSurvivor = new Uint8Array(s3.count);
let survivorBytes = 0;
let survivorCount = 0;
for (let n = 0; n < s3.count; n++) {
  const id = idOf(s3, n);
  if (!ids2.has(id) || ids1.has(id)) continue;
  isSurvivor[n] = 1;
  survivorCount++;
  survivorBytes += sizeOf(s3, n);
  const key = `${typeOf(s3, n)}: ${nameOf(s3, n)}`;
  const g = groups.get(key) ?? { count: 0, bytes: 0, sample: n };
  g.count++;
  g.bytes += sizeOf(s3, n);
  groups.set(key, g);
}
console.log(`\n== survivors: allocated between snapshots 1 and 2, still alive in 3: ${survivorCount} objects, ${kb(survivorBytes)}`);
const top = [...groups.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 12);
for (const [key, g] of top) console.log(`  ${String(g.count).padStart(8)} × ${kb(g.bytes)}  ${key}`);

// pick the biggest group of real JS objects (not strings, not V8 internals) as the suspect
const suspect = top.find(([key]) => key.startsWith('object: ') && !key.startsWith('object: system')) ?? top[0];
if (!suspect || survivorCount === 0) {
  console.log('\nno survivors: nothing allocated during exercise 1 outlived exercise 2. No leak in the JS heap.');
  process.exit(0);
}
const sample = suspect[1].sample;
const full = reach(s3, -1, true);
console.log(`\n== shortest retainer path from the GC roots to a sample suspect (${label(s3, sample)})`);
const pathNodes: number[] = [];
for (let n = sample; n !== -1 && n !== 0; n = full.parentNode![n]!) pathNodes.unshift(n);
console.log(`  ${label(s3, 0)}`);
for (const n of pathNodes) console.log(`    └─ ${edgeName(s3, full.parentEdge![n]!)} → ${label(s3, n)}`);

console.log('\n== retained size of each node on that path (bytes freed if that node alone were gone; ≈ DevTools "Retained Size")');
let dominator = -1;
for (const n of pathNodes) {
  const without = reach(s3, n);
  let survivorsFreed = 0;
  for (let i = 0; i < s3.count; i++) if (isSurvivor[i] && !without.seen[i]) survivorsFreed += sizeOf(s3, i);
  const share = survivorsFreed / survivorBytes;
  console.log(`  ${kb(full.bytes - without.bytes)} retained · frees ${(share * 100).toFixed(1).padStart(5)}% of survivor bytes · ${label(s3, n)}`);
  // the deepest USER-VISIBLE object (not a V8 internal like a Map's backing table)
  // whose removal frees ~all of them: that is the thing to fix in the code
  if (share > 0.9 && typeOf(s3, n) === 'object' && !nameOf(s3, n).startsWith('system')) dominator = n;
}
if (dominator >= 0) {
  console.log(`\n== DOMINATOR (deepest user-visible object on the path freeing > 90% of the survivor bytes): ${label(s3, dominator)}`);
  console.log(`   reached via ${edgeName(s3, full.parentEdge![dominator]!)} from ${label(s3, full.parentNode![dominator]!)}`);
}
