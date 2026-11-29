/**
 * Ch 14 Ex 4: a fail-fast ConfigModule. Remove a required secret and the process
 * REFUSES TO START (exit 78, every problem listed), instead of booting and failing
 * later, on one rarely-hit route, in front of a partner.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';

const SECRET_A = 'a'.repeat(64); // test-only values, generated here, never deployed
const SECRET_B = 'b'.repeat(64);

/** Boot src/nest/main.ts; resolve with its exit code, or with the port once it listens. */
function boot(env: Record<string, string>): Promise<{ code: number | null; port?: number; stderr: string; kill: () => void }> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PULSELY_') && k !== 'NODE_ENV'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/nest/main.ts'], { env: { ...clean, PORT: '0', HOST: '127.0.0.1', PULSELY_QUIET: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  const kill = () => void child.kill('SIGKILL');
  return new Promise((resolve) => {
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      const m = /listening on 127\.0\.0\.1:(\d+)/.exec(d);
      if (m) resolve({ code: null, port: Number(m[1]), stderr, kill });
    });
    child.on('exit', (code) => resolve({ code, stderr, kill }));
  });
}

describe('Ex 4: fail at boot, not under load', () => {
  it('NODE_ENV=production without the secrets: refuses to start (exit 78) and names every missing value', async () => {
    const r = await boot({ NODE_ENV: 'production' });
    expect(r.code).toBe(78);
    expect(r.stderr).toMatch(/PULSELY_CURSOR_SECRET: required/);
    expect(r.stderr).toMatch(/PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET: required/);
  }, 20_000);

  it('NODE_ENV=production with a lab switch on: refuses to start', async () => {
    const r = await boot({ NODE_ENV: 'production', PULSELY_CURSOR_SECRET: SECRET_A, PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET: SECRET_B, PULSELY_LAB_ROUTES: '1' });
    expect(r.code).toBe(78);
    expect(r.stderr).toMatch(/PULSELY_LAB_ROUTES: lab routes are never served/);
  }, 20_000);

  it('NODE_ENV=production with the secrets: boots and serves', async () => {
    const r = await boot({ NODE_ENV: 'production', PULSELY_CURSOR_SECRET: SECRET_A, PULSELY_CLEARINGHOUSE_WEBHOOK_SECRET: SECRET_B });
    try {
      expect(r.port).toBeGreaterThan(0);
      expect((await fetch(`http://127.0.0.1:${r.port}/healthz`)).status).toBe(200);
    } finally {
      r.kill();
    }
  }, 20_000);

  it('THE CONTRAST (development): the same missing secret boots fine, and surfaces later, on one route, as a 503 to the payer', async () => {
    const r = await boot({ NODE_ENV: 'development' });
    try {
      expect(r.port).toBeGreaterThan(0);
      expect((await fetch(`http://127.0.0.1:${r.port}/v1/appointment-slots`)).status).toBe(200); // everything looks healthy…
      const hook = await fetch(`http://127.0.0.1:${r.port}/v1/webhooks/claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(hook.status).toBe(503); // …until the clearinghouse calls
    } finally {
      r.kill();
    }
  }, 20_000);
});
