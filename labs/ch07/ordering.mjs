// Ch 7 Exercise 1: predict-then-run. Runs the §4 snippet in a FRESH process N
// times, (a) from the top-level module and (b) inside an fs.readFile callback,
// and tallies the observed orders.
//   node labs/ch07/ordering.mjs [runs]
import { execFileSync } from 'node:child_process';

const SNIPPET = `
console.log('1: sync start');
setTimeout(() => console.log('2: setTimeout 0'), 0);
setImmediate(() => console.log('3: setImmediate'));
Promise.resolve().then(() => console.log('4: promise then'));
process.nextTick(() => console.log('5: nextTick'));
console.log('6: sync end');`;

const variants = {
  'top-level module': SNIPPET,
  'inside fs.readFile callback': `require('node:fs').readFile(__filename, () => {${SNIPPET}\n});`,
};

const runs = Number(process.argv[2] ?? 200);
for (const [name, code] of Object.entries(variants)) {
  const tally = new Map();
  const firstTen = [];
  for (let i = 0; i < runs; i++) {
    const order = execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' })
      .trim().split('\n').map((l) => l.split(':')[0]).join(' ');
    tally.set(order, (tally.get(order) ?? 0) + 1);
    if (i < 10) firstTen.push(order);
  }
  console.log(`## ${name} (${runs} fresh processes, Node ${process.version})`);
  console.log(`  first 10 runs: ${firstTen.join(' | ')}`);
  for (const [order, n] of [...tally].sort((a, b) => b[1] - a[1])) console.log(`  ${order}   ×${n}`);
}
