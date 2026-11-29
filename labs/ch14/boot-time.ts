/**
 * Ch 14 §5 ("the honest cost"): BOOT time per transport, compiled (dist/), from
 * spawn to the "listening" line. 7 boots each, alternating; median and range.
 *
 *   npm run build && npx tsx labs/ch14/boot-time.ts
 */
import { spawn } from 'node:child_process';

const ENTRIES = { 'node:http': 'dist/src/v1/main.js', express: 'dist/src/express/main.js', nest: 'dist/src/nest/main.js' } as const;

function bootOnce(entry: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const child = spawn(process.execPath, [entry], { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', PULSELY_QUIET: '1' }, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.on('data', (d: Buffer) => {
      if (/listening on/.test(d.toString())) {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        child.kill('SIGKILL');
        resolve(ms);
      }
    });
    child.on('exit', (code) => code !== null && code !== 0 && reject(new Error(`${entry} exited ${code}`)));
  });
}

const results: Record<string, number[]> = { 'node:http': [], express: [], nest: [] };
for (let i = 0; i < 7; i++) for (const [name, entry] of Object.entries(ENTRIES)) results[name]?.push(await bootOnce(entry));
console.log(`boot time (spawn → listening), compiled, node ${process.version}, 7 runs each`);
for (const [name, xs] of Object.entries(results)) {
  const s = [...xs].sort((a, b) => a - b);
  console.log(`  ${name.padEnd(10)} median ${s[3]?.toFixed(0)} ms  (min ${s[0]?.toFixed(0)}, max ${s[6]?.toFixed(0)})`);
}
