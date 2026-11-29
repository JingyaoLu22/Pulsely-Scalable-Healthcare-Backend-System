/**
 * Pulsely's Express service entry point (Ch 13).
 *
 *   npm run start:express                # 0.0.0.0:3100, same env as start:v1
 *
 * The same v1 handlers, contract, problem+json registry, rate limiter and
 * lifecycle as `npm run start:v1`; only the TRANSPORT differs: the cross-cutting
 * steps are an ordered Express middleware pipeline (src/express/app.ts, STACK).
 * The process wiring (env parse → exit 78, pools, DB, secrets, ADR-008 drain,
 * signals) is shared: src/v1/bootstrap.ts.
 *
 * Ch 13 env additions (src/v1/env.ts):
 *   PULSELY_TLS_CERT_FILE / PULSELY_TLS_KEY_FILE   serve TLS (ADR-006: the edge re-encrypts to us)
 *   PULSELY_CORS_ORIGINS                           browser origins allowed (exact, comma-separated)
 */
import { boot } from '../v1/bootstrap.js';
import { asListener, createExpressApp } from './app.js';

boot({
  name: 'Pulsely (Express)',
  listener: (options, config) => asListener(createExpressApp(options, { corsOrigins: config.PULSELY_CORS_ORIGINS }).app),
});
