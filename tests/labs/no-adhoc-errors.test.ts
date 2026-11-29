/**
 * Ch 10 Ex 4, last step: "grep the codebase and delete every ad-hoc
 * res.json({ error })". Deleting them once is easy; this ratchet keeps them
 * deleted. In src/, an error status may only be produced by the problem+json
 * writers (src/lib/problem.ts registry → v0 problemResponse / v1 writeProblem /
 * v1 clientError). Any other way of putting a 4xx/5xx on the wire fails the build,
 * unless the line carries a written `problem-exempt:` justification.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { codeOnly } from '../../labs/tools/boundary-audit.js';

const FORBIDDEN: Array<[string, RegExp]> = [
  ['ad-hoc { error } body', /\{\s*error\s*:/],
  ['json(4xx/5xx) outside the registry', /\bjson\(\s*[45]\d\d\b/],
  ['raw error statusCode', /\bstatusCode\s*=\s*[45]\d\d\b/],
  ['writeHead(4xx/5xx)', /\bwriteHead\(\s*[45]\d\d\b/],
  ['send(res, 4xx/5xx)', /\bsend\(\s*res\s*,\s*(\{\s*status\s*:\s*)?[45]\d\d\b/],
  // Ch 13 (book Ex 2: "forbid ad-hoc res.json({error})"): the Express idioms. Every error goes through next(err) → the mapper.
  ['Express res.status(4xx/5xx)', /\.status\(\s*[45]\d\d\b/],
  ['Express res.sendStatus(4xx/5xx)', /\.sendStatus\(\s*[45]\d\d\b/],
];

function* tsFiles(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* tsFiles(p);
    else if (p.endsWith('.ts')) yield p;
  }
}

export function adHocErrors(root: string): string[] {
  const hits: string[] = [];
  for (const file of tsFiles(root)) {
    const raw = fs.readFileSync(file, 'utf8').split('\n');
    const code = codeOnly(raw.join('\n')).split('\n'); // comments and string contents blanked
    code.forEach((line, i) => {
      for (const [what, re] of FORBIDDEN) {
        if (re.test(line) && !/problem-exempt:/.test(raw[i] ?? '')) hits.push(`${file}:${i + 1} ${what}: ${(raw[i] ?? '').trim()}`);
      }
    });
  }
  return hits;
}

describe('no ad-hoc error shapes (Ch 10 Ex 4)', () => {
  it('the detector catches each forbidden shape (and ignores comments and strings)', () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'adhoc-'));
    fs.writeFileSync(
      path.join(dir, 'bad.ts'),
      [
        "res.json({ error: 'nope' });",
        "return json(404, { message: 'x' });",
        'res.statusCode = 500;',
        'res.writeHead(403);',
        "send(res, { status: 429, body: {} });",
        "res.status(502).json({ detail: 'x' });",
        'res.sendStatus(404);',
        "// json(404, { error: 'in a comment' })",
        "const s = 'json(500, { error })';",
        "json(503, {}); // problem-exempt: a reason",
      ].join('\n'),
    );
    expect(adHocErrors(dir).map((h) => h.split(' ').slice(1).join(' ').split(':')[0])).toEqual([
      'ad-hoc { error } body',
      'json(4xx/5xx) outside the registry',
      'raw error statusCode',
      'writeHead(4xx/5xx)',
      'send(res, 4xx/5xx)',
      'Express res.status(4xx/5xx)',
      'Express res.sendStatus(4xx/5xx)',
    ]);
  });

  it('src/ has none', () => {
    expect(adHocErrors('src')).toEqual([]);
  });
});
