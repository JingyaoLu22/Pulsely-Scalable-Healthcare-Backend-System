/**
 * Getting CPU work OFF the event loop (Ch 7 §5, fixes (b) and (c)). Minimal
 * fixed-size pools. Ch 8 replaces them with a real pool library (piscina) and
 * deals with transfer costs; these exist to compare the strategies.
 *
 *   (b) createWorkerPool : N worker_threads. Same process, other threads,
 *                          data crosses by structured clone (postMessage).
 *   (c) createProcessPool: N child processes. Separate heaps and crash
 *                          domains, data crosses an IPC pipe as serialized JSON.
 *
 * Both ship the job's SOURCE (fn.toString()), so the function must be
 * self-contained. Jobs queue FIFO when every executor is busy (unbounded
 * here; bounded queues and load shedding are Ch 30/33).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { Worker } from 'node:worker_threads';

export interface OffloadPool {
  readonly kind: 'worker_threads' | 'child_process';
  readonly size: number;
  run(arg: number): Promise<number>;
  /** Jobs waiting for a free executor (the queue depth: a saturation signal). */
  queued(): number;
  close(): Promise<void>;
}

interface Job {
  arg: number;
  resolve: (n: number) => void;
  reject: (e: Error) => void;
}

/** A transport-agnostic executor: send one job, get one result back. */
interface Executor {
  send(id: number, arg: number): void;
  onResult(cb: (id: number, result: number) => void): void;
  onFailure(cb: (err: Error) => void): void;
  terminate(): Promise<void>;
}

function createPool(kind: OffloadPool['kind'], size: number, spawnExecutor: () => Executor): OffloadPool {
  const queue: Job[] = [];
  const inFlight = new Map<number, { exec: Executor; job: Job }>();
  const idle: Executor[] = [];
  const all = new Set<Executor>();
  let nextId = 1;
  let closed = false;

  const dispatch = () => {
    while (idle.length && queue.length) {
      const exec = idle.pop();
      const job = queue.shift();
      if (exec === undefined || job === undefined) throw new Error('offload dispatch invariant violated'); // the loop condition guarantees both
      const id = nextId++;
      inFlight.set(id, { exec, job });
      exec.send(id, job.arg);
    }
  };

  const add = () => {
    const exec = spawnExecutor();
    all.add(exec);
    exec.onResult((id, result) => {
      const entry = inFlight.get(id);
      if (!entry) return;
      inFlight.delete(id);
      entry.job.resolve(result);
      idle.push(exec);
      dispatch();
    });
    exec.onFailure((err) => {
      // Fail whatever this executor was running, replace it, keep serving.
      for (const [id, entry] of inFlight) {
        if (entry.exec === exec) {
          inFlight.delete(id);
          entry.job.reject(err);
        }
      }
      all.delete(exec);
      const at = idle.indexOf(exec);
      if (at !== -1) idle.splice(at, 1);
      if (!closed) {
        add();
        dispatch();
      }
    });
    idle.push(exec);
  };

  for (let i = 0; i < size; i++) add();

  return {
    kind,
    size,
    run(arg) {
      if (closed) return Promise.reject(new Error('pool closed'));
      return new Promise<number>((resolve, reject) => {
        queue.push({ arg, resolve, reject });
        dispatch();
      });
    },
    queued: () => queue.length,
    async close() {
      closed = true;
      for (const job of queue.splice(0)) job.reject(new Error('pool closed'));
      await Promise.all([...all].map((e) => e.terminate()));
    },
  };
}

/** (b) worker_threads: the function runs on another thread of THIS process. */
export function createWorkerPool(fn: (arg: number) => number, size: number): OffloadPool {
  const source = `
    const { parentPort } = require('node:worker_threads');
    const fn = ${fn.toString()};
    parentPort.on('message', ({ id, arg }) => parentPort.postMessage({ id, result: fn(arg) }));`;
  return createPool('worker_threads', size, () => {
    const w = new Worker(source, { eval: true });
    return {
      send: (id, arg) => w.postMessage({ id, arg }),
      onResult: (cb) => w.on('message', (m: { id: number; result: number }) => cb(m.id, m.result)),
      onFailure: (cb) => {
        w.on('error', cb);
        w.on('exit', (code) => code !== 0 && cb(new Error(`worker exited with code ${code}`)));
      },
      terminate: async () => {
        await w.terminate();
      },
    };
  });
}

/** (c) child processes: the function runs in a separate Node PROCESS over an IPC pipe. */
export function createProcessPool(fn: (arg: number) => number, size: number): OffloadPool {
  const source = `
    const fn = ${fn.toString()};
    process.on('message', ({ id, arg }) => process.send({ id, result: fn(arg) }));
    process.on('disconnect', () => process.exit(0)); // parent gone: don't linger as an orphan`;
  return createPool('child_process', size, () => {
    const child: ChildProcess = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let terminating = false;
    return {
      send: (id, arg) => child.send({ id, arg }),
      onResult: (cb) => child.on('message', (m: { id: number; result: number }) => cb(m.id, m.result)),
      onFailure: (cb) => {
        child.on('error', cb);
        child.on('exit', (code, signal) => !terminating && cb(new Error(`child exited (${code ?? signal})`)));
      },
      terminate: () =>
        new Promise<void>((resolve) => {
          terminating = true;
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once('exit', () => resolve());
          child.kill();
        }),
    };
  });
}
