/**
 * A capture group the pattern makes MANDATORY. If it is missing, the regex and
 * the code disagree, which is a bug: fail loudly instead of asserting `m[1]!` (Ch 9 Ex 2).
 */
export function group(m: RegExpExecArray, i: number): string {
  const v = m[i];
  if (v === undefined) throw new Error(`route regex group ${i} missing`);
  return v;
}
