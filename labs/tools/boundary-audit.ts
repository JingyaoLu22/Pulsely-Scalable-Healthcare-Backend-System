/**
 * Ch 9 Exercise 2: the boundary audit, made mechanical.
 *
 * The book's starting point is a grep: grep -rnE '\bas\b|\bany\b|!\.' src/ --include='*.ts'
 * A grep also matches comments and strings ("…as soon as…"), and it misses
 * `x!)` / `x![0]`. This tool strips comments, strings and template-literal text
 * first, then finds the trust assertions:
 *   - `as T`        a type assertion (no runtime check); `as const` is reported separately
 *                   because it only narrows a literal and asserts nothing about outside data
 *   - `any`         checking switched off
 *   - `x!`          a non-null assertion
 *   - `@ts-expect-error` / `@ts-ignore` / `@ts-nocheck`: a type error switched off
 *                   (these live in comments, so the book's grep never sees them)
 *
 * A hit is AUDITED when its line, or the line just above, carries a
 * `boundary-ok: <why>` comment, i.e. a reviewer has written down what runtime
 * check (or invariant) earned it. Everything else is UNAUDITED: the risk surface.
 * (The book's alternative, typescript-eslint's no-explicit-any / no-unsafe-*, does
 * not support TypeScript 7 yet; see docs/chapters/chapter-09.md.)
 *
 *   node dist/labs/tools/boundary-audit.js [dir=src] [--list] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';

export interface Hit {
  file: string;
  line: number;
  kind: 'as' | 'as const' | 'any' | 'non-null' | 'ts-suppress';
  audited: boolean;
  text: string;
}

/** Blank out comments, string literals and template text, keeping line structure and columns. */
export function codeOnly(src: string): string {
  let out = '';
  let i = 0;
  const templateDepth: number[] = []; // brace depth at which each open template's `${` started
  let braces = 0;
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? src.length : end;
      out += blank(src.slice(i, stop));
      i = stop;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += blank(src.slice(i, stop));
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      out += c + blank(src.slice(i + 1, j)) + (src[j] ?? '');
      i = j + 1;
    } else if (c === '`' || (c === '}' && templateDepth.length && templateDepth[templateDepth.length - 1] === braces)) {
      // template text runs until the closing backtick or the next `${`
      if (c === '}') templateDepth.pop();
      let j = i + 1;
      while (j < src.length && src[j] !== '`' && !(src[j] === '$' && src[j + 1] === '{')) j += src[j] === '\\' ? 2 : 1;
      out += c + blank(src.slice(i + 1, j));
      if (src[j] === '$') {
        templateDepth.push(braces);
        out += '${';
        i = j + 2;
      } else {
        out += src[j] ?? '';
        i = j + 1;
      }
    } else {
      if (c === '{') braces++;
      if (c === '}') braces--;
      out += c;
      i++;
    }
  }
  return out;
}

export function auditSource(file: string, src: string): Hit[] {
  const raw = src.split('\n');
  const code = codeOnly(src).split('\n');
  const hits: Hit[] = [];
  const auditedAt = (i: number) => /boundary-ok:/.test(raw[i] ?? '') || /boundary-ok:/.test(raw[i - 1] ?? '');
  code.forEach((line, i) => {
    const push = (kind: Hit['kind']) => hits.push({ file, line: i + 1, kind, audited: auditedAt(i), text: raw[i]!.trim() });
    for (const m of line.matchAll(/\bas\s+(const\b)?/g)) {
      // `import … { x as y }`, `export { x as y }`, `import * as ns`, `export * as ns` are renames,
      // not assertions. Only those statement forms are skipped: `export const f = (x as T)` IS one.
      if (/^\s*import\b/.test(line) || /^\s*export\s+(type\s+)?[{*]/.test(line) || /\*\s*$/.test(line.slice(0, m.index))) continue;
      push(m[1] ? 'as const' : 'as');
    }
    for (const _ of line.matchAll(/(?<![\w$.])any\b(?!\s*[:(])/g)) push('any');
    // x!.y  x![i]  x!)  x!,  x!;  f()!  arr[i]!   (but not != / !==)
    for (const _ of line.matchAll(/[\w$)\]]!(?=[.[),;\s]|$)(?!=)/g)) push('non-null');
    if (/\/\/\s*@ts-(expect-error|ignore|nocheck)\b/.test(raw[i] ?? '')) push('ts-suppress');
  });
  return hits;
}

export function auditDir(dir: string): Hit[] {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) files.push(p);
    }
  };
  walk(dir);
  return files.sort().flatMap((f) => auditSource(f, fs.readFileSync(f, 'utf8')));
}

// CLI
if (process.argv[1] && /boundary-audit\.(js|ts)$/.test(process.argv[1])) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--')) ?? 'src';
  const hits = auditDir(dir);
  if (args.includes('--json')) {
    console.log(JSON.stringify(hits, null, 2));
  } else {
    const count = (k: Hit['kind'], audited?: boolean) => hits.filter((h) => h.kind === k && (audited === undefined || h.audited === audited)).length;
    console.log(`boundary audit of ${dir}/ (${new Set(hits.map((h) => h.file)).size} files with hits)`);
    for (const k of ['as', 'any', 'non-null', 'ts-suppress', 'as const'] as const)
      console.log(`  ${k.padEnd(11)} ${String(count(k)).padStart(4)} total · ${String(count(k, true)).padStart(4)} audited · ${String(count(k, false)).padStart(4)} UNAUDITED`);
    const risk = hits.filter((h) => !h.audited && h.kind !== 'as const').length;
    console.log(`  risk surface (unaudited as/any/!/ts-suppress): ${risk}`);
    if (args.includes('--list'))
      for (const h of hits) console.log(`  ${h.audited ? 'ok ' : h.kind === 'as const' ? '-- ' : 'XX '} ${h.kind.padEnd(11)} ${h.file}:${h.line}  ${h.text.slice(0, 110)}`);
  }
}
