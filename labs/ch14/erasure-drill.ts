/**
 * Ch 14 §4: TYPE ERASURE, measured on THIS toolchain (TypeScript 7, tsx/esbuild, vitest).
 *
 *   npx tsx labs/ch14/erasure-drill.ts
 *
 * Nest finds a constructor's dependencies by TYPE through `design:paramtypes`, metadata
 * the compiler emits only with `emitDecoratorMetadata`. tsx (esbuild) and vitest cannot
 * emit it; TypeScript 7's own emit can (checked: `__metadata("design:paramtypes", [Clock])`).
 * So the same source would wire correctly in `dist/` and silently not under tsx.
 *
 *   A. injection by type        BOOTS FINE. The dependency is `undefined`, and the first
 *                               request that touches it is a 500: a wiring error at
 *                               request time, the opposite of "fail at boot".
 *   B. explicit @Inject(token)  works on every toolchain: Pulsely's rule (fitness test 4)
 */
import 'reflect-metadata';
import { Controller, Get, Inject, Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

@Injectable()
class Clock {
  now() {
    return 42;
  }
}

@Controller('by-type')
class ByTypeController {
  constructor(private readonly clock: Clock) {} // resolved by TYPE: needs design:paramtypes
  @Get() get() {
    return { now: this.clock.now() };
  }
}

@Controller('by-token')
class ByTokenController {
  constructor(@Inject(Clock) private readonly clock: Clock) {} // resolved by an explicit token
  @Get() get() {
    return { now: this.clock.now() };
  }
}

@Module({ providers: [Clock], controllers: [ByTypeController, ByTokenController] })
class DrillModule {}

export async function runErasureDrill() {
  const app = await NestFactory.create(DrillModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const call = async (path: string) => {
    const r = await fetch(`${url}${path}`);
    return `${r.status} ${await r.text()}`;
  };
  const out = {
    paramtypes: String(Reflect.getMetadata('design:paramtypes', ByTypeController)),
    booted: true,
    byType: await call('/by-type'),
    byToken: await call('/by-token'),
  };
  await app.close();
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await runErasureDrill();
  console.log(`erasure drill · tsx (esbuild) · @nestjs/core 12.5.0\n`);
  console.log(`  design:paramtypes on ByTypeController: ${r.paramtypes}`);
  console.log(`  the app booted: ${r.booted}`);
  console.log(`  A. injection by type     GET /by-type  → ${r.byType}`);
  console.log(`  B. explicit @Inject      GET /by-token → ${r.byToken}`);
}
