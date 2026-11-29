import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { EnvError, parseEnv } from '../../src/v1/env.js';

describe('parseEnv (Ch 9: process.env is a boundary)', () => {
  it('defaults, typed', () => {
    const c = parseEnv({});
    expect(c.PORT).toBe(3100);
    expect(c.PULSELY_DRAIN_DEADLINE_MS).toBe(30_000);
    expect(c.PULSELY_QUIET).toBe(false);
    expect(c.PULSELY_TRUSTED_PROXIES).toEqual([]);
    expect(c.DATABASE_URL).toBeUndefined();
  });

  it('parses values and treats an empty string as unset', () => {
    const c = parseEnv({ PORT: '0', PULSELY_QUIET: '1', PULSELY_TRUSTED_PROXIES: '10.0.0.0/8, 127.0.0.1', PULSELY_DRAIN_DEADLINE_MS: '' });
    expect(c.PORT).toBe(0);
    expect(c.PULSELY_QUIET).toBe(true);
    expect(c.PULSELY_TRUSTED_PROXIES).toEqual(['10.0.0.0/8', '127.0.0.1']);
    expect(c.PULSELY_DRAIN_DEADLINE_MS).toBe(30_000);
  });

  it('reports EVERY problem at once, including typos', () => {
    let err: unknown;
    try {
      parseEnv({ PORT: 'abc', PULSELY_PANEL_MODE: 'turbo', DATABASE_URL: 'mysql://x', PULSELY_DRAIN_DEADLNE_MS: '5000', PULSELY_QUIET: 'yes' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EnvError);
    const problems = err instanceof EnvError ? err.problems.join('\n') : '';
    expect(problems).toMatch(/PULSELY_DRAIN_DEADLNE_MS: unknown PULSELY_ variable/);
    expect(problems).toMatch(/^PORT:/m);
    expect(problems).toMatch(/^PULSELY_PANEL_MODE:/m);
    expect(problems).toMatch(/^DATABASE_URL:/m);
    expect(problems).toMatch(/^PULSELY_QUIET:/m);
  });

  it('Ch 13: TLS files come in pairs, and CORS origins must be bare http(s) origins (no wildcard, no path)', () => {
    const problems = (env: NodeJS.ProcessEnv) => {
      try {
        parseEnv(env);
        return '';
      } catch (e) {
        return e instanceof EnvError ? e.problems.join('\n') : String(e);
      }
    };
    expect(problems({ PULSELY_TLS_CERT_FILE: '/certs/internal.fullchain.pem' })).toMatch(/set PULSELY_TLS_CERT_FILE and PULSELY_TLS_KEY_FILE together/);
    expect(problems({ PULSELY_TLS_CERT_FILE: 'a.pem', PULSELY_TLS_KEY_FILE: 'a.key' })).toBe('');
    expect(problems({ PULSELY_CORS_ORIGINS: '*' })).toMatch(/PULSELY_CORS_ORIGINS/); // `*` with credentials is the classic CORS misconfiguration
    expect(problems({ PULSELY_CORS_ORIGINS: 'https://app.pulsely.example/login' })).toMatch(/must be a bare origin/);
    expect(problems({ PULSELY_CORS_ORIGINS: 'javascript:alert(1)' })).toMatch(/PULSELY_CORS_ORIGINS/);
    expect(parseEnv({ PULSELY_CORS_ORIGINS: 'https://app.pulsely.example, http://localhost:5173' }).PULSELY_CORS_ORIGINS).toEqual(['https://app.pulsely.example', 'http://localhost:5173']);
    expect(parseEnv({}).PULSELY_CORS_ORIGINS).toEqual(['https://app.pulsely.example']);
  });

  it('Ch 13: unreadable TLS files are a configuration error (exit 78), not a stack trace', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/express/main.ts'], {
      env: { ...process.env, PORT: '0', PULSELY_TLS_CERT_FILE: '/nonexistent/cert.pem', PULSELY_TLS_KEY_FILE: '/nonexistent/key.pem' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const code = await new Promise<number | null>((r) => child.on('exit', r));
    expect(code).toBe(78);
    expect(stderr).toMatch(/\[config\][^]*TLS: .*no such file/i);
  });

  it('black box: the server refuses to boot (exit 78) and says why', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/v1/main.ts'], {
      env: { ...process.env, PORT: '0', PULSELY_EXPORT_TIME_CAP_MS: '-5' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const code = await new Promise<number | null>((r) => child.on('exit', r));
    expect(code).toBe(78);
    expect(stderr).toMatch(/PULSELY_EXPORT_TIME_CAP_MS: must be a non-negative integer/);
  });
});
