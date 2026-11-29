/**
 * Ch 13 Ex 1, part two: port ONE real Pulsely route onto `tinyexpress`, params
 * and all: `GET /encounters/:encounterId`, with the same session auth, the same
 * "not yours ≡ absent" rule, the same response mapper and ETag, and a 4-arg
 * error mapper that writes problem+json through the Ch 10 chokepoint.
 *
 *   npx tsx labs/ch13/tiny-encounters.ts      # serves on 127.0.0.1:3113, prints a few probes
 *
 * Everything here is the PULSELY part (auth, domain, contract); the routing,
 * params and error forwarding are the ~60-line engine in tinyexpress.ts.
 */
import { ProblemError } from '../../src/lib/problem.js';
import { requireActor } from '../../src/v1/actor.js';
import { createClinicalStore, type ClinicalStore } from '../../src/v1/clinical-store.js';
import { toEncounterResponse } from '../../src/v1/contracts/encounters.js';
import { EncounterIdSchema } from '../../src/v1/domain/ids.js';
import { etagFor, sendJson, writeProblem } from '../../src/v1/http.js';
import { createApp, type Next, type Req, type Res } from './tinyexpress.js';

export function tinyPulsely(clinical: ClinicalStore) {
  const app = createApp();

  app.get('/encounters/:encounterId', (req, res) => {
    const actor = requireActor(req); // sync throw → 401, forwarded by the engine's try/catch
    const id = EncounterIdSchema.safeParse(req.params?.encounterId);
    const e = id.success ? clinical.getEncounter(id.data) : undefined;
    if (!e || !actor.careTeam.has(e.patientId)) throw new ProblemError('not-found', 'encounter not found'); // not yours ≡ absent
    sendJson(res, 200, toEncounterResponse(e), { ETag: etagFor(e.version), 'Cache-Control': 'no-store' });
  });

  // FOUR parameters: the only thing that puts this layer on the error lane.
  app.use((err: unknown, req: Req, res: Res, _next: Next) => {
    const problem = err instanceof ProblemError ? err : new ProblemError('internal', 'internal error');
    writeProblem(res, problem, String(req.headers['x-request-id'] ?? 'tiny'));
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const clinical = createClinicalStore({ worklist: true });
  const [first] = clinical.listEncounters();
  const server = tinyPulsely(clinical).listen(3113, '127.0.0.1', async () => {
    const base = 'http://127.0.0.1:3113';
    const probes: Array<[string, string, Record<string, string>]> = [
      ['an encounter on the care team', `/encounters/${first?.id}`, { cookie: 'pulsely_session=sess-reyes' }],
      ['the same id, another care team', `/encounters/${first?.id}`, { cookie: 'pulsely_session=sess-okafor' }],
      ['no session', `/encounters/${first?.id}`, {}],
      ['not a uuid', '/encounters/123', { cookie: 'pulsely_session=sess-reyes' }],
      ['no such route', '/nope', {}],
    ];
    for (const [label, path, headers] of probes) {
      const r = await fetch(base + path, { headers });
      console.log(`${label.padEnd(32)} GET ${path.replace(first?.id ?? '', ':id').padEnd(16)} → ${r.status} ${(await r.text()).slice(0, 90)}`);
    }
    server.close();
  });
}
