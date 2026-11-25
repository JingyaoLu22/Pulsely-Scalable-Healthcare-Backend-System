/**
 * A BOUNDED worker-thread pool built on piscina (Ch 8 §5: "never spawn a worker
 * per request"). It replaces Ch 7's minimal pool for in-process CPU offload.
 *
 * piscina needs a worker MODULE FILE. The self-contained task functions' source
 * (fn.toString()) is written to a temp .mjs named by a content hash, so the
 * same code runs under tsx, vitest and compiled dist/.
 *
 * The queue is bounded (`maxQueue`): when every thread is busy AND the queue is
 * full, `run` rejects at once instead of piling work up in memory. That is
 * where backpressure meets a wall.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Piscina, move } from 'piscina';

/** Any one-argument function: `never` is the parameter type every such function accepts (contravariance), no `any` needed. */
type Task = (arg: never) => unknown;

export interface CpuPool {
  /** Run a named task. Its argument is STRUCTURED-CLONED into the worker (a deep copy). */
  run<T>(task: string, arg: unknown): Promise<T>;
  /** Run a named task, MOVING the ArrayBuffer (zero-copy; the sender loses access). */
  runTransfer<T>(task: string, buffer: ArrayBuffer): Promise<T>;
  stats(): { threads: number; queued: number; completed: number };
  close(): Promise<void>;
}

export function createCpuPool(tasks: Record<string, Task>, opts: { maxThreads: number; maxQueue: number }): CpuPool {
  const source = Object.entries(tasks)
    .map(([name, fn]) => `export const ${name} = ${fn.toString()};`)
    .join('\n');
  const file = path.join(os.tmpdir(), `pulsely-cpu-tasks-${createHash('sha256').update(source).digest('hex').slice(0, 16)}.mjs`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, source, { mode: 0o644 });

  const pool = new Piscina({
    filename: file,
    minThreads: 1,
    maxThreads: opts.maxThreads,
    maxQueue: opts.maxQueue,
    idleTimeout: 30_000,
  });

  return {
    run: (task, arg) => pool.run(arg, { name: task }),
    runTransfer: (task, buffer) => pool.run(move(buffer), { name: task }),
    stats: () => ({ threads: pool.threads.length, queued: pool.queueSize, completed: pool.completed }),
    close: () => pool.destroy(),
  };
}
