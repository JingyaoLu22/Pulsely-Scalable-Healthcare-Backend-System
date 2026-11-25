/**
 * CPU-bound tasks that may run on a worker thread (Ch 8 Ex 4). Each function
 * is SELF-CONTAINED (no imports, no closures): its source is written into the
 * piscina worker module, so it must make sense on its own.
 */

/**
 * Analyze an inbound FHIR bundle (synthetic): count resources by type and find
 * critical potassium results (LOINC 2823-3, > 6.0 mmol/L). The input can be the
 * raw UTF-8 bytes (parsed here), the JSON text, or an already-parsed object.
 */
export function analyzeBundle(input: unknown): { resources: number; byType: Record<string, number>; criticalPotassium: number } {
  // A third-party payload (Ch 9 §2: "lab result callbacks" are an edge): everything is
  // `unknown` and narrowed field by field. Self-contained, so no zod in here.
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  let bundle: unknown = input;
  if (input instanceof ArrayBuffer) bundle = JSON.parse(new TextDecoder().decode(new Uint8Array(input)));
  else if (ArrayBuffer.isView(input)) bundle = JSON.parse(new TextDecoder().decode(input));
  else if (typeof input === 'string') bundle = JSON.parse(input);
  // a Map, not `{}`: a resourceType of "__proto__" must count, not rewrite the object's prototype
  const byType = new Map<string, number>();
  let criticalPotassium = 0;
  const entries: unknown[] = isRecord(bundle) && Array.isArray(bundle.entry) ? bundle.entry : [];
  for (const e of entries) {
    const r = isRecord(e) ? e.resource : undefined;
    const type = isRecord(r) && typeof r.resourceType === 'string' ? r.resourceType : 'Unknown';
    byType.set(type, (byType.get(type) ?? 0) + 1);
    if (type !== 'Observation' || !isRecord(r)) continue;
    const coding: unknown = isRecord(r.code) && Array.isArray(r.code.coding) ? r.code.coding[0] : undefined;
    const value: unknown = isRecord(r.valueQuantity) ? r.valueQuantity.value : undefined;
    if (isRecord(coding) && coding.code === '2823-3' && typeof value === 'number' && value > 6.0) criticalPotassium++;
  }
  return { resources: entries.length, byType: Object.fromEntries(byType), criticalPotassium };
}

/** Build a synthetic FHIR bundle of roughly `targetBytes` (lab/test data only). */
export function syntheticBundle(targetBytes: number): string {
  const entries: string[] = [];
  let size = 0;
  for (let i = 0; size < targetBytes; i++) {
    const k = (3.0 + ((i * 37) % 45) / 10).toFixed(1); // 3.0 … 7.4 mmol/L
    const entry =
      i % 4 === 0
        ? `{"resource":{"resourceType":"Patient","id":"p-${i}","name":[{"family":"Synthetic","given":["Patient${i}"]}],"birthDate":"1970-01-01"}}`
        : `{"resource":{"resourceType":"Observation","id":"o-${i}","status":"final","subject":{"reference":"Patient/p-${i - (i % 4)}"},"code":{"coding":[{"system":"http://loinc.org","code":"2823-3","display":"Potassium"}]},"valueQuantity":{"value":${k},"unit":"mmol/L"},"note":[{"text":"synthetic lab result, not real data"}]}}`;
    entries.push(entry);
    size += entry.length + 1;
  }
  return `{"resourceType":"Bundle","type":"collection","entry":[${entries.join(',')}]}`;
}
