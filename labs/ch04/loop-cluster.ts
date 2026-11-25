/**
 * Ch 4 §6 fix for "one core at 100%, seven idle": run one event-loop PROCESS
 * per core. The primary forks N workers that each run loop-server; node:cluster
 * shares the listening socket and spreads connections across them.
 * Parallelism comes from processes, not from the loop.
 *
 *   WORKERS=8 PORT=3300 node dist/labs/ch04/loop-cluster.js
 */
import cluster from 'node:cluster';
import os from 'node:os';

if (cluster.isPrimary) {
  const workers = Number(process.env.WORKERS ?? os.availableParallelism());
  for (let i = 0; i < workers; i++) cluster.fork();
  console.log(`cluster primary pid=${process.pid} forked ${workers} event-loop workers`);
  process.on('SIGTERM', () => {
    for (const w of Object.values(cluster.workers ?? {})) w?.kill();
    process.exit(0);
  });
} else {
  await import('./loop-server.js');
}
