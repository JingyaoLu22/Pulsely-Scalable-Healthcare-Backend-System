/**
 * Pulsely v0 routes: `path → handler → state → ruling`, with no framework.
 *
 *   GET  /                        → {"service":"pulsely","version":0}
 *   GET  /patients/:id            → one synthetic patient
 *   GET  /patients/:id/vitals     → that patient's vitals
 *   POST /patients/:id/vitals     → record a vital (JSON body)
 *   POST /patients/:id/documents  → accept a scanned document (binary body; Ch 3)
 *
 * Handlers are SYNCHRONOUS on purpose. Responses on one HTTP/1.1 connection must
 * go out in request order (the pipelining invariant). With synchronous handlers
 * that order holds trivially. Once handlers await a database, the server must
 * queue responses per connection. Ch 7's `http` module does that for us.
 *
 * Errors use ad-hoc `{ error }` bodies. Ch 10 replaces them with one
 * problem+json chokepoint (and the book asks us to delete every ad-hoc shape then).
 */
import { createHash } from 'node:crypto';
import { json, type HttpResponse, type ParsedRequest } from './http1.js';
import type { Store } from './store.js';

export type Handler = (req: ParsedRequest) => HttpResponse;

const PATIENT = /^\/patients\/([A-Za-z0-9-]+)$/;
const VITALS = /^\/patients\/([A-Za-z0-9-]+)\/vitals$/;
const DOCUMENTS = /^\/patients\/([A-Za-z0-9-]+)\/documents$/;

export function createApp(store: Store): Handler {
  return (req) => {
    const { method, path } = req;
    let m: RegExpExecArray | null;

    if (path === '/') {
      if (method !== 'GET') return methodNotAllowed('GET');
      return json(200, { service: 'pulsely', version: 0 });
    }

    if ((m = PATIENT.exec(path))) {
      if (method !== 'GET') return methodNotAllowed('GET');
      const patient = store.getPatient(m[1]!);
      return patient ? json(200, patient) : json(404, { error: 'patient not found' });
    }

    if ((m = VITALS.exec(path))) {
      const patientId = m[1]!;
      if (!store.getPatient(patientId)) return json(404, { error: 'patient not found' });

      if (method === 'GET') return json(200, { items: store.listVitals(patientId) });
      if (method === 'POST') return recordVital(store, patientId, req.body);
      return methodNotAllowed('GET, POST');
    }

    if ((m = DOCUMENTS.exec(path))) {
      const patientId = m[1]!;
      if (method !== 'POST') return methodNotAllowed('POST');
      if (!store.getPatient(patientId)) return json(404, { error: 'patient not found' });
      // v0 receives the WHOLE body into memory before this handler runs: the
      // framer buffers Content-Length bytes. That is exactly the off-heap
      // pressure Ch 3 Exercise 4 measures. The document is fingerprinted and
      // acknowledged, NOT stored. Object storage arrives in Ch 29, and
      // streaming bodies (instead of buffering them) in Ch 8.
      return json(201, {
        patientId,
        bytes: req.body.length,
        sha256: createHash('sha256').update(req.body).digest('hex'),
      });
    }

    return json(404, { error: 'not found' });
  };
}

function recordVital(store: Store, patientId: string, body: Buffer): HttpResponse {
  let parsed: unknown;
  try {
    // fatal: true makes invalid UTF-8 an error, not U+FFFD garbage in a chart.
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return json(400, { error: 'body must be valid UTF-8 JSON' });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return json(400, { error: 'body must be a JSON object' });
  }
  const input = parsed as Record<string, unknown>;
  // DELIBERATELY NAIVE: the fields are copied without type checks, so
  // {"value":"72"} (a string) is stored as-is. Ch 9's parse gate fixes this.
  // Note what we do NOT take from the client: the patient id comes from the
  // URL, the id and the timestamp come from the server. We copy only named
  // fields (never spread the body) so a client cannot overwrite them.
  const vital = store.addVital(patientId, { type: input.type, value: input.value, unit: input.unit });
  return json(201, vital);
}

function methodNotAllowed(allow: string): HttpResponse {
  return json(405, { error: 'method not allowed' }, { Allow: allow });
}
