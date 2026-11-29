/**
 * Ch 9: the parse gate over HTTP. POST /encounters, POST /claims (v1) and
 * POST /patients/:id/vitals (v0's handler, delegated). Every hostile input must
 * fail AT THE DOOR with a status and an issue that names the field.
 *
 * Ch 10 changed the STATUSES on purpose (ADR-010's policy table), not the gate:
 * well-formed JSON that fails the schema is 422 (was 400; 400 is now only for
 * syntax), a patient/encounter you may not see reads exactly like a missing one
 * (422 unknown_*, was 403), and POST /claims needs an Idempotency-Key.
 */
import { signedEncounter } from '../helpers/v1-server.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { createLoopLagMonitor } from '../../src/v1/loop-lag.js';
import { createProcessPool } from '../../src/v1/offload.js';
import { rankPanelSync } from '../../src/v1/panel.js';
import { createCpuPool, type CpuPool } from '../../src/v1/piscina-pool.js';
import { analyzeBundle } from '../../src/v1/tasks.js';
import { createV1Server } from '../../src/v1/server.js';
import { createStore } from '../../src/v0/store.js';

let server: http.Server;
let base: string;
let cpu: CpuPool;

beforeAll(async () => {
  cpu = createCpuPool({ rankPanelSync, analyzeBundle }, { maxThreads: 1, maxQueue: 4 });
  server = createV1Server({
    store: createStore(),
    lifecycle: { isReady: () => true },
    chartsDir: path.resolve('data/synthetic/charts'),
    lag: createLoopLagMonitor(10),
    panelIterations: 1000,
    defaultPanelMode: 'block',
    pools: { cpu: () => cpu, process: () => createProcessPool(rankPanelSync, 1) },
    maxBodyBytes: 64 * 1024,
    exportMaxRows: 10,
    exportTimeCapMs: 1000,
    fhirMaxBodyBytes: 1024 * 1024,
    chartCacheEntries: 10,
    trustedProxies: [],
    labRoutes: false,
    pbkdf2Iterations: 1000,
    headersTimeoutMs: 10_000,
    requestTimeoutMs: 30_000,
    keepAliveTimeoutMs: 5_000,
    maxHeaderBytes: 16 * 1024,
    log: () => {},
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await cpu.close();
});

const reyes = 'pulsely_session=sess-reyes'; // care team: p-1001, p-1003
const okafor = 'pulsely_session=sess-okafor'; // care team: p-1002
const nakamura = 'pulsely_session=sess-nakamura'; // covering on p-1001, p-1003: can SEE Reyes's encounters, may not bill them
const post = (p: string, body: unknown, cookie = reyes, contentType = 'application/json') =>
  fetch(`${base}${p}`, {
    method: 'POST',
    // a fresh key per call: every POST /claims here is a NEW logical submission (Ch 10)
    headers: { cookie, 'content-type': contentType, ...(p === '/claims' ? { 'idempotency-key': randomUUID() } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const firstIssue = async (res: Response) => (await res.json()).issues?.[0] as { path: string; code: string } | undefined;
const encounter = { patientId: 'p-1001', reason: 'Follow-up: BP check (home readings high)', durationMinutes: 20, scheduledFor: '2026-12-01T09:00:00-05:00' };

describe('POST /encounters', () => {
  it('201 with the response DTO: no createdBy, no version, no providerId', async () => {
    const res = await post('/encounters', encounter);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ patientId: 'p-1001', status: 'scheduled', durationMinutes: 20, scheduledFor: '2026-12-01T14:00:00.000Z' });
    expect(body).not.toHaveProperty('createdBy');
    expect(body).not.toHaveProperty('version');
    expect(body).not.toHaveProperty('providerId');
  });

  it('the door: 401 without a session, 415 without JSON, 400 on broken JSON', async () => {
    expect((await post('/encounters', encounter, '')).status).toBe(401);
    expect((await post('/encounters', encounter, reyes, 'text/plain')).status).toBe(415);
    expect((await post('/encounters', '{"patientId":', reyes)).status).toBe(400);
  });

  it('422 names the field: over-posted providerId, bad types, out-of-range values', async () => {
    let res = await post('/encounters', { ...encounter, providerId: 'c-okafor' }); // try to schedule on someone else's calendar
    expect(res.status).toBe(422);
    expect(await firstIssue(res)).toMatchObject({ path: '(body)', code: 'unrecognized_keys' });
    res = await post('/encounters', { ...encounter, durationMinutes: '20' });
    expect(await firstIssue(res)).toMatchObject({ path: 'durationMinutes', code: 'invalid_type' });
    res = await post('/encounters', { ...encounter, durationMinutes: 4000 });
    expect(await firstIssue(res)).toMatchObject({ path: 'durationMinutes', code: 'too_big' });
    res = await post('/encounters', { ...encounter, scheduledFor: 'next tuesday' });
    expect(await firstIssue(res)).toMatchObject({ path: 'scheduledFor', code: 'invalid_format' });
  });

  it('a ReDoS payload against the production gate is a fast 422', async () => {
    const t = performance.now();
    const res = await post('/encounters', { ...encounter, reason: 'a'.repeat(40) + '!' });
    expect(res.status).toBe(422);
    expect(await firstIssue(res)).toMatchObject({ path: 'reason' });
    expect(performance.now() - t).toBeLessThan(500);
    const huge = await post('/encounters', { ...encounter, reason: 'word '.repeat(2000) });
    expect(await firstIssue(huge)).toMatchObject({ path: 'reason', code: 'too_big' }); // bounded BEFORE the regex runs
  });

  it('semantic checks after the gate: unknown patient and off-team patient are the SAME 422', async () => {
    const missing = await post('/encounters', { ...encounter, patientId: 'p-9999' });
    const offTeam = await post('/encounters', { ...encounter, patientId: 'p-1002' }); // exists, but not Dr. Reyes's patient
    expect([missing.status, offTeam.status]).toEqual([422, 422]);
    expect(await firstIssue(missing)).toMatchObject({ path: 'patientId', code: 'unknown_patient' });
    expect(await firstIssue(offTeam)).toMatchObject({ path: 'patientId', code: 'unknown_patient' }); // existence is PHI (ADR-010)
  });
});

describe('POST /claims', () => {
  const newEncounter = () => signedEncounter(base, { prefix: '', body: encounter }); // Ch 14: signed-before-billed
  const claim = (encounterId: string) => ({ encounterId, cptCode: '99213', units: 2, chargeAmountCents: 15_000 });

  it('201: totalCents computed from typed values, response DTO only', async () => {
    const res = await post('/claims', claim(await newEncounter()));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ cptCode: '99213', units: 2, chargeAmountCents: 15_000, totalCents: 30_000, status: 'submitted' });
    expect(body).not.toHaveProperty('createdBy');
    expect(body).not.toHaveProperty('patientId');
  });

  it('the §1 incident: a stringy charge is rejected at the gate, never multiplied', async () => {
    const res = await post('/claims', { ...claim(await newEncounter()), chargeAmountCents: '150.00' });
    expect(res.status).toBe(422);
    expect(await firstIssue(res)).toMatchObject({ path: 'chargeAmountCents', code: 'invalid_type' });
  });

  it('over-posting: role / totalCents / status are rejected, not ignored', async () => {
    const id = await newEncounter();
    for (const extra of [{ role: 'admin' }, { totalCents: 1 }, { status: 'paid' }]) {
      const res = await post('/claims', { ...claim(id), ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(422);
      expect(await firstIssue(res)).toMatchObject({ code: 'unrecognized_keys' });
    }
  });

  it('units from a sloppy client: "2" is fine, true / "0x10" are not', async () => {
    const id = await newEncounter();
    expect((await post('/claims', { ...claim(id), units: '2' })).status).toBe(201);
    expect((await post('/claims', { ...claim(id), units: true })).status).toBe(422);
    expect((await post('/claims', { ...claim(id), units: '0x10' })).status).toBe(422);
  });

  it('unknown or invisible encounter 422; visible but not yours to bill 403', async () => {
    expect(await firstIssue(await post('/claims', claim('3f1c2a8e-9b7d-4c1e-8f2a-1b2c3d4e5f60')))).toMatchObject({ path: 'encounterId', code: 'unknown_encounter' });
    const id = await newEncounter();
    expect(await firstIssue(await post('/claims', claim(id), okafor))).toMatchObject({ path: 'encounterId', code: 'unknown_encounter' }); // can't see it
    expect((await post('/claims', claim(id), nakamura)).status).toBe(403); // covering: sees it, isn't the rendering provider
  });
});

describe('POST /patients/:id/vitals (v0 handler, gated since Ch 9)', () => {
  it('accepts a well-formed reading', async () => {
    expect((await post('/patients/p-1001/vitals', { type: 'heart_rate', value: 72, unit: 'bpm' })).status).toBe(201);
  });
  it('rejects the Ch 2 debt: {"value":"72"} and other impossible readings', async () => {
    for (const bad of [
      { type: 'heart_rate', value: '72', unit: 'bpm' }, // string value (stored as-is until Ch 9)
      { type: 'spo2', value: 720, unit: '%' }, // out of range
      { type: 'heart_rate', value: 72, unit: '%' }, // wrong unit for the type
      { type: 'mood', value: 5, unit: 'stars' }, // unknown type
      { type: 'spo2', value: 97, unit: '%', patientId: 'p-1002' }, // server-owned field
    ]) {
      expect((await post('/patients/p-1001/vitals', bad)).status, JSON.stringify(bad)).toBe(422);
    }
  });
});

describe('query params are parsed too', () => {
  it('?mode= outside the enum is a 400, not a cast', async () => {
    expect((await fetch(`${base}/panel?mode=__proto__`)).status).toBe(400);
    expect((await fetch(`${base}/fhir/bundles/analyze?mode=fast`, { method: 'POST', body: '{}' })).status).toBe(400);
  });
});
