/**
 * Ch 9: what zod 4 actually does with each hostile input at the gate (evidence for the schema choices).
 *   npx tsx labs/ch09/zod-probe.ts
 */
import { z } from 'zod';
const S = z.strictObject({ cents: z.number().int().positive(), units: z.coerce.number().int().min(1).max(999), id: z.uuid() }).brand<'ValidatedClaim'>();
const show = (label: string, v: unknown) => { const r = S.safeParse(v); console.log(label.padEnd(28), r.success ? 'OK ' + JSON.stringify(r.data) : 'FAIL ' + JSON.stringify(r.error.issues.map(i => ({ path: i.path, code: i.code, msg: i.message })))); };
const id = '3f1c2a8e-9b7d-4c1e-8f2a-1b2c3d4e5f60';
show('good', { cents: 15000, units: 2, id });
show('stringy cents', { cents: '150.00', units: 2, id });
show('stringy units "2"', { cents: 15000, units: '2', id });
show('units "abc"', { cents: 15000, units: 'abc', id });
show('units "" (coerce→0)', { cents: 15000, units: '', id });
show('units null (coerce→0)', { cents: 15000, units: null, id });
show('units true (coerce→1!)', { cents: 15000, units: true, id });
show('extra role', { cents: 15000, units: 2, id, role: 'admin' });
show('__proto__ key', JSON.parse(`{"cents":15000,"units":2,"id":"${id}","__proto__":{"isAdmin":true}}`));
const C = z.coerce.number().int().positive();
console.log('coerce on cents "150.00" →', JSON.stringify(C.safeParse('150.00')));
const P = z.string().max(5).pipe(z.string().regex(/^(\w+\s?)*$/));
console.log('pipe stops after max:', JSON.stringify(P.safeParse('a'.repeat(50) + '!').error?.issues.map(i => i.code)));

// z.coerce.number() is Number(x). What else does that let through?
const book = z.coerce.number().int().min(1).max(999);
// Pulsely's units: a JSON integer, or a string of 1-3 decimal digits, nothing else
const strictUnits = z.union([z.number(), z.string().regex(/^\d{1,3}$/).transform(Number)]).pipe(z.number().int().min(1).max(999));
console.log('\nunits input        book z.coerce          Pulsely strictUnits');
for (const v of [2, '2', true, '0x10', '1e2', ' 2 ', '2.0', [3], '', null]) {
  const a = book.safeParse(v);
  const b = strictUnits.safeParse(v);
  console.log(`${JSON.stringify(v).padEnd(18)} ${(a.success ? 'OK ' + a.data : 'FAIL').padEnd(22)} ${b.success ? 'OK ' + b.data : 'FAIL'}`);
}
