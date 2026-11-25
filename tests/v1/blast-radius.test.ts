/**
 * The Ch 7 §1 incident as a BLACK-BOX test: the server runs in its OWN process
 * (a client in the same process would share the one event loop and be frozen
 * too, which is exactly the point, but it makes in-process measurement lie).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';

let child: ChildProcess;
let base: string;

beforeAll(async () => {
  child = spawn(process.execPath, ['--import', 'tsx', 'src/v1/main.ts'], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', PULSELY_QUIET: '1', PULSELY_PANEL_ITERATIONS: '200000000', PULSELY_PANEL_POOL_SIZE: '2' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  base = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', (d: Buffer) => {
      const m = /listening on ([\d.]+):(\d+)/.exec(d.toString());
      if (m) resolve(`http://${m[1]}:${m[2]}`);
    });
    child.once('exit', (code) => reject(new Error(`v1 exited early (${code})`)));
  });
}, 20_000);
afterAll(() => {
  child.kill('SIGTERM');
});

async function healthzDuring(mode: string): Promise<{ healthzMs: number; panelMs: number }> {
  const panel = fetch(`${base}/panel?mode=${mode}`).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 30)); // OUR loop is free: the server is another process
  const t = performance.now();
  await fetch(`${base}/healthz`);
  const healthzMs = performance.now() - t;
  return { healthzMs, panelMs: (await panel).computeMs };
}

describe('Ch 7 §1: one CPU-bound endpoint vs the do-nothing health check', () => {
  it('mode=block: /healthz waits for the panel to finish', async () => {
    await healthzDuring('worker'); // warm up (JIT, pool spawn)
    const { healthzMs, panelMs } = await healthzDuring('block');
    expect(panelMs).toBeGreaterThan(80);
    expect(healthzMs).toBeGreaterThan(panelMs * 0.5);
  }, 20_000);

  it.each(['chunk', 'worker', 'process'])('mode=%s: /healthz stays fast while the panel computes', async (mode) => {
    const { healthzMs } = await healthzDuring(mode);
    expect(healthzMs).toBeLessThan(40);
  }, 20_000);
});
