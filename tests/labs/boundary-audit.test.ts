import { describe, expect, it } from 'vitest';
import { auditDir, auditSource, codeOnly } from '../../labs/tools/boundary-audit.js';

const kinds = (src: string) => auditSource('x.ts', src).map((h) => `${h.kind}${h.audited ? '+ok' : ''}`);

describe('boundary-audit scanner (Ch 9 Ex 2)', () => {
  it('finds as / any / non-null in code', () => {
    expect(kinds('const a = b as Foo;')).toEqual(['as']);
    expect(kinds('let x: any = 1;')).toEqual(['any']);
    expect(kinds('f(m[1]!); g(x!.y); h(arr[0]!)')).toEqual(['non-null', 'non-null', 'non-null']);
    expect(kinds('const t = [1, 2] as const;')).toEqual(['as const']);
    expect(kinds('export const f = (r: R) => (r as unknown as T);')).toEqual(['as', 'as']); // a regression: once missed
    expect(kinds('// @ts-expect-error overloads\nf(...xs);')).toEqual(['ts-suppress']);
  });

  it('ignores comments, strings, template text, renames and != / !==', () => {
    expect(kinds('// this is as good as any\nconst s = "as any"; const t = `as ${x} any`;')).toEqual([]);
    expect(kinds("import { a as b } from 'm'; import * as ns from 'n'; export { c as d }; export * as e from 'o';")).toEqual([]);
    expect(kinds('if (a != b && c !== d && !e) {}')).toEqual([]);
    expect(codeOnly('a /* as */ b').length).toBe('a /* as */ b'.length); // columns preserved
  });

  it('counts a hit as audited only with a boundary-ok note on its line or the line above', () => {
    expect(kinds('const a = b as Foo; // boundary-ok: checked above')).toEqual(['as+ok']);
    expect(kinds('// boundary-ok: loop bound\nconst x = arr[i]!;')).toEqual(['non-null+ok']);
    expect(kinds('// unrelated\n\nconst x = arr[i]!;')).toEqual(['non-null']);
  });
});

describe('the ratchet: src/ has ZERO unaudited trust assertions', () => {
  it('every remaining as/any/! in src/ carries a written justification', () => {
    const unaudited = auditDir('src').filter((h) => !h.audited && h.kind !== 'as const');
    expect(unaudited.map((h) => `${h.file}:${h.line} ${h.kind} ${h.text}`)).toEqual([]);
  });
});
