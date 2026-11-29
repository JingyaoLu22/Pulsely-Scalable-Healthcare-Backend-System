/**
 * Ch 14 Ex 5: the two classic DI failures, pinned (the timings are in
 * docs/chapters/evidence/chapter-14/scope-drill.txt; these are the correctness facts).
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { runCycleDrill } from '../../labs/ch14/cycle-drill.js';
import { leakCount } from '../../labs/ch14/scope-drill.js';

describe('Ex 5a: a circular dependency', () => {
  it('is refused (symbol tokens: by a crash in Nest 12.5’s own message; string tokens: the real diagnosis; class tokens: before Nest runs), the forwardRef bandage boots with a half-built object, and the port fix boots clean', async () => {
    const r = await runCycleDrill();
    expect(r.A1).toEqual({ outcome: 'Nest refuses to build the graph', detail: 'Cannot convert a Symbol value to a string' });
    expect(r.A2.detail).toMatch(/A circular dependency has been detected inside "EncounterRecords"/);
    expect(r.B).toEqual({ outcome: 'ReferenceError (before Nest runs)', detail: "Cannot access 'Billing' before initialization" });
    expect(r.C.outcome).toBe('boots');
    expect(r.C.detail).toMatch(/TypeError: Cannot read properties of undefined/);
    expect(r.D.outcome).toBe('boots');
  });
});

async function served(variant: 'singleton' | 'bubbled' | 'leaky') {
  const child = spawn(process.execPath, ['--import', 'tsx', 'labs/ch14/scope-drill.ts', '--serve', variant], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((r) => child.stdout.on('data', (d: Buffer) => r(Number(/PORT (\d+)/.exec(d.toString())?.[1]))));
  const stats = async () => (await (await fetch(`http://127.0.0.1:${port}/stats`)).json()) as { indexBuilds: number; controllerBuilds: number };
  return { port, stats, stop: () => void child.kill() };
}

describe('Ex 5b: scope', () => {
  it('a singleton that stores the caller on `this` across an await answers some requests for the WRONG clinician; the stateless singleton never does', async () => {
    const leaky = await served('leaky');
    const clean = await served('singleton');
    try {
      expect((await leakCount(leaky.port)).wrong).toBeGreaterThan(0);
      expect((await leakCount(clean.port)).wrong).toBe(0);
    } finally {
      leaky.stop();
      clean.stop();
    }
  }, 30_000);

  it('scope bubbling: a hot singleton that depends on a request-scoped provider is rebuilt (with its controller) on EVERY request', async () => {
    const bubbled = await served('bubbled');
    const clean = await served('singleton');
    try {
      for (let i = 0; i < 25; i++) await Promise.all([fetch(`http://127.0.0.1:${bubbled.port}/panel?as=c-reyes&q=1`), fetch(`http://127.0.0.1:${clean.port}/panel?as=c-reyes&q=1`)]);
      // 26 = 25 panel requests + this /stats request itself: its handler never touches the index,
      // but the controller depends on it, so it is rebuilt anyway (that IS the bubbling)
      expect(await bubbled.stats()).toEqual({ indexBuilds: 26, controllerBuilds: 26 });
      expect(await clean.stats()).toEqual({ indexBuilds: 1, controllerBuilds: 1 });
    } finally {
      bubbled.stop();
      clean.stop();
    }
  }, 30_000);
});
