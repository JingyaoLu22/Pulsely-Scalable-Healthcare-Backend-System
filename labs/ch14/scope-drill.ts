/**
 * Ch 14 Ex 5b: SCOPE, the two classic failures, measured.
 *
 *   npm run build && npx tsx labs/ch14/scope-drill.ts
 *
 * PanelIndex is a "hot singleton": its constructor indexes 2,000 synthetic patients
 * (a realistic warm-up). GET /panel?as=<clinician>&q=<text> searches that clinician's panel.
 *
 *   singleton  PanelIndex is a singleton; the controller passes the clinician as an ARGUMENT
 *   bubbled    PanelIndex depends on a REQUEST-scoped RequestContext → Nest makes PanelIndex
 *              (and the controller) request-scoped too: the index is rebuilt on EVERY request
 *   leaky      PanelIndex stays a singleton but STORES the clinician on `this` across an await:
 *              under concurrency, one clinician's request answers with another's identity
 *
 * Throughput: the raw-socket loadgen (a separate process), 16 connections × 6 s each.
 * (?as= is a toy identity for the drill only; Pulsely's real one is the session, Ch 32.)
 */
import 'reflect-metadata';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Inject, Injectable, Module, Query, Scope } from '@nestjs/common';
import { NestFactory, REQUEST } from '@nestjs/core';
import type { IncomingMessage } from 'node:http';

type Variant = 'singleton' | 'bubbled' | 'leaky';
const stats = { indexBuilds: 0, controllerBuilds: 0 };
const PATIENTS = Array.from({ length: 2000 }, (_, i) => ({ id: `p-${10_000 + i}`, name: `Synthetic Patient ${i}`, clinician: i % 2 ? 'c-reyes' : 'c-okafor' }));
const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

class Index {
  readonly byClinician = new Map<string, Array<{ id: string; key: string }>>();
  constructor() {
    stats.indexBuilds++;
    for (const p of PATIENTS) this.byClinician.set(p.clinician, [...(this.byClinician.get(p.clinician) ?? []), { id: p.id, key: fold(p.name) }]);
  }
  search(clinician: string, q: string) {
    const needle = fold(q);
    return (this.byClinician.get(clinician) ?? []).filter((p) => p.key.includes(needle)).length;
  }
}

function moduleFor(variant: Variant) {
  const INDEX = Symbol('PanelIndex');
  const CONTEXT = Symbol('RequestContext');

  @Injectable({ scope: Scope.REQUEST })
  class RequestContext {
    readonly clinician: string;
    constructor(@Inject(REQUEST) req: IncomingMessage) {
      this.clinician = new URL(req.url ?? '/', 'http://x').searchParams.get('as') ?? 'anonymous';
    }
  }

  /** bubbled: a "singleton" that needs the request context, so it can't stay one */
  @Injectable()
  class BubbledIndex extends Index {
    constructor(@Inject(CONTEXT) readonly ctx: RequestContext) {
      super();
    }
  }

  /** leaky: a singleton that remembers who asked (on `this`) across an await */
  class LeakyIndex extends Index {
    private current = '';
    async searchAs(clinician: string, q: string) {
      this.current = clinician;
      await new Promise((r) => setTimeout(r, Math.random() * 3)); // any await: a DB call, a cache read…
      return { servedFor: this.current, count: this.search(this.current, q) };
    }
  }

  @Controller()
  class PanelController {
    constructor(@Inject(INDEX) private readonly index: Index | BubbledIndex | LeakyIndex) {
      stats.controllerBuilds++;
    }
    @Get('panel')
    async panel(@Query('as') as: string, @Query('q') q: string) {
      if (this.index instanceof LeakyIndex) return { asked: as, ...(await this.index.searchAs(as, q ?? '')) };
      const clinician = this.index instanceof BubbledIndex ? this.index.ctx.clinician : as; // explicit argument vs injected context
      return { asked: as, servedFor: clinician, count: this.index.search(clinician, q ?? '') };
    }
    @Get('stats')
    stats() {
      return stats;
    }
  }

  const index =
    variant === 'bubbled'
      ? [{ provide: CONTEXT, useClass: RequestContext }, { provide: INDEX, useClass: BubbledIndex }]
      : [{ provide: INDEX, useFactory: () => (variant === 'leaky' ? new LeakyIndex() : new Index()) }];

  @Module({ providers: index, controllers: [PanelController] })
  class PanelModule {}
  return PanelModule;
}

async function serve(variant: Variant): Promise<number> {
  const app = await NestFactory.create(moduleFor(variant), { logger: false });
  await app.listen(0, '127.0.0.1');
  const address: AddressInfo | string | null = app.getHttpServer().address();
  return typeof address === 'object' && address ? address.port : 0;
}

function load(port: number): Promise<{ rps: number; p50: number; p99: number; ok: number; total: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/labs/tools/loadgen.js', 'load', '--conns', '16', '--duration', '6', '--port', String(port), '--path', '/panel?as=c-reyes&q=patient%201'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.on('exit', () => {
      try {
        const r = JSON.parse(out);
        const total = Object.values<number>(r.statuses).reduce((a, b) => a + b, 0);
        resolve({ rps: r.rps, p50: r.latencyMs.p50, p99: r.latencyMs.p99, ok: r.statuses['200'] ?? 0, total });
      } catch (e) {
        reject(e);
      }
    });
  });
}

/** 200 concurrent requests from two clinicians, alternating: how many are answered for the WRONG one? */
export async function leakCount(port: number): Promise<{ wrong: number; total: number }> {
  const asks = Array.from({ length: 200 }, (_, i) => (i % 2 ? 'c-reyes' : 'c-okafor'));
  const answers = await Promise.all(asks.map((as) => fetch(`http://127.0.0.1:${port}/panel?as=${as}&q=x`).then((r) => r.json() as Promise<{ asked: string; servedFor: string }>)));
  return { wrong: answers.filter((a) => a.asked !== a.servedFor).length, total: answers.length };
}

if (process.argv[2] === '--serve') {
  const port = await serve((process.argv[3] ?? 'singleton') as Variant); // boundary-ok: lab CLI argument
  console.log(`PORT ${port}`);
} else if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(`scope drill · node ${process.version} · @nestjs/core 12.5.0 · 16 conns × 6 s per variant\n`);
  for (const variant of ['singleton', 'bubbled', 'leaky'] as const) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'labs/ch14/scope-drill.ts', '--serve', variant], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise<number>((r) => child.stdout.on('data', (d: Buffer) => r(Number(/PORT (\d+)/.exec(d.toString())?.[1]))));
    const leaks = await leakCount(port);
    const perf = await load(port);
    const s = (await (await fetch(`http://127.0.0.1:${port}/stats`)).json()) as typeof stats;
    child.kill();
    console.log(
      `  ${variant.padEnd(9)} rps=${String(Math.round(perf.rps)).padStart(6)}  p50=${perf.p50}ms p99=${perf.p99}ms  ` +
        `index built ${s.indexBuilds}× · controller built ${s.controllerBuilds}× (for ${perf.total + 201} requests)  ` +
        `wrong-clinician answers: ${leaks.wrong}/${leaks.total}`,
    );
  }
}
