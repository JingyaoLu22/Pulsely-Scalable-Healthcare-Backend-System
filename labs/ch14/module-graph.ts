/**
 * Ch 14 Ex 1, checked: the module graph AS THE CONTAINER BUILT IT (imports and the
 * exports each module offers), to compare with the diagram drawn before the code
 * (docs/chapters/chapter-14.md §4). Built over a synthetic fixture: no env needed.
 *
 *   npx tsx labs/ch14/module-graph.ts
 */
import 'reflect-metadata';
import path from 'node:path';
import { NestFactory, ModulesContainer } from '@nestjs/core';
import { createLoopLagMonitor } from '../../src/v1/loop-lag.js';
import { createStore } from '../../src/v0/store.js';
import { AppModule } from '../../src/nest/app.module.js';

const options = {
  store: createStore(),
  lifecycle: { isReady: () => true },
  chartsDir: path.resolve('data/synthetic/charts'),
  lag: createLoopLagMonitor(10),
  panelIterations: 1000,
  defaultPanelMode: 'block' as const,
  pools: { cpu: () => { throw new Error('unused'); }, process: () => { throw new Error('unused'); } },
  maxBodyBytes: 65_536,
  exportMaxRows: 10,
  exportTimeCapMs: 1000,
  fhirMaxBodyBytes: 1_048_576,
  chartCacheEntries: 10,
  trustedProxies: [],
  labRoutes: false,
  pbkdf2Iterations: 1000,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  maxHeaderBytes: 16_384,
  log: () => {},
};

const app = await NestFactory.createApplicationContext(AppModule.fromOptions(options), { logger: false });
const modules = [...app.get(ModulesContainer).values()].filter((m) => !/^Internal/.test(m.metatype.name));
const name = (t: unknown) => (typeof t === 'function' ? t.name : typeof t === 'symbol' ? t.description ?? String(t) : String(t));
console.log('module → imports | exports');
for (const m of modules.sort((a, b) => a.metatype.name.localeCompare(b.metatype.name))) {
  const imports = [...m.imports].map((i) => i.metatype.name).filter((n) => !/^Internal/.test(n));
  const exports = [...m.exports].map(name);
  console.log(`  ${m.metatype.name.padEnd(18)} → ${imports.join(', ') || '(none)'}  |  ${exports.join(', ') || '(nothing)'}`);
}
await app.close();
