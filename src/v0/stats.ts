/**
 * The three meters (Ch 3): CPU time, memory, file descriptors, read from
 * inside the process.
 *
 * - Memory: process.memoryUsage(). RSS = V8 heap resident + off-heap
 *   (Buffers show up in `external`/`arrayBuffers`, NOT in `heapUsed`).
 * - FDs: count the entries of the per-process fd table (/proc/self/fd on Linux,
 *   /dev/fd on macOS) and compare against the soft RLIMIT_NOFILE.
 * - CPU: cumulative user/system CPU time from process.resourceUsage().
 *
 * Linux additionally exposes /proc/self/status (VmRSS, VmSize, FDSize, Threads),
 * the exact fields the book's exercise reads.
 */
import { z } from 'zod';
import { errnoCode } from '../lib/errors.js';
import fs from 'node:fs';

export interface ProcessStats {
  pid: number;
  rssKB: number;
  heapTotalKB: number;
  heapUsedKB: number;
  externalKB: number;
  arrayBuffersKB: number;
  openFds: number | null;
  fdSoftLimit: number | null;
  cpuUserMs: number;
  cpuSystemMs: number;
  /** Linux only: selected /proc/self/status fields. */
  procStatus?: Record<string, string>;
}

const kb = (bytes: number) => Math.round(bytes / 1024);

export function countOpenFds(): number | null {
  for (const dir of ['/proc/self/fd', '/dev/fd']) {
    try {
      // readdir itself opens one fd for the directory; subtract it.
      return fs.readdirSync(dir).length - 1;
    } catch (err) {
      // Counting fds needs an fd. If the table is full, the failure IS the
      // measurement: we are at the limit (learned the hard way in Ch 3 Ex 2).
      if (errnoCode(err) === 'EMFILE') return cachedLimit ?? null;
      /* otherwise try the next location */
    }
  }
  return null;
}

let cachedLimit: number | null | undefined;

const ReportLimits = z.object({ userLimits: z.object({ open_files: z.object({ soft: z.union([z.number(), z.string()]) }) }) });

/** The soft RLIMIT_NOFILE. Read once and cached (it doesn't change at runtime here). */
export function fdSoftLimit(): number | null {
  if (cachedLimit !== undefined) return cachedLimit;
  try {
    // getReport() is typed `object`: PARSE the one field we need instead of asserting a shape
    const parsed = ReportLimits.safeParse(process.report.getReport());
    const soft = parsed.success ? parsed.data.userLimits.open_files.soft : undefined;
    cachedLimit = typeof soft === 'number' ? soft : soft === 'unlimited' ? Infinity : null;
  } catch {
    cachedLimit = null;
  }
  return cachedLimit;
}

function procStatus(): Record<string, string> | undefined {
  try {
    const wanted = new Set(['VmSize', 'VmRSS', 'FDSize', 'Threads']);
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync('/proc/self/status', 'utf8').split('\n')) {
      const [key, value] = line.split(':');
      if (key && value && wanted.has(key)) out[key] = value.trim();
    }
    return out;
  } catch {
    return undefined; // not Linux
  }
}

export function processStats(): ProcessStats {
  const mem = process.memoryUsage();
  const cpu = process.resourceUsage();
  const status = procStatus();
  return {
    pid: process.pid,
    rssKB: kb(mem.rss),
    heapTotalKB: kb(mem.heapTotal),
    heapUsedKB: kb(mem.heapUsed),
    externalKB: kb(mem.external),
    arrayBuffersKB: kb(mem.arrayBuffers),
    openFds: countOpenFds(),
    fdSoftLimit: fdSoftLimit(),
    cpuUserMs: Math.round(cpu.userCPUTime / 1000),
    cpuSystemMs: Math.round(cpu.systemCPUTime / 1000),
    ...(status ? { procStatus: status } : {}),
  };
}
