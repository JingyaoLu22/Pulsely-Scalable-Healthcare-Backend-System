/**
 * OpsModule (Ch 14): the LAST route, a catch-all for everything the feature
 * modules don't own, in the node:http dispatcher's precedence:
 *   a contract path with an unsupported method → 405 + Allow (the contract router knows)
 *   GET /graphql                               → 405, Allow: POST
 *   an ops route (/metrics, /panel, /exports/encounters, /fhir/…, lab routes) → served
 *   a v0 domain route (health, readiness, chart, vitals, documents, formulary) → v0's handler
 *   anything else                              → 404 problem
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { All, Controller, Inject, Module, Req, Res } from '@nestjs/common';
import { ProblemError } from '../lib/problem.js';
import { requestIdOf, setRouteLabel, V0_ROUTES } from '../express/app.js';
import type { V1Services } from '../v1/app.js';
import { fullUrl } from '../v1/resources.js';
import { Public } from './http/route.js';
import { PlatformModule } from './platform.module.js';
import { KERNEL } from './tokens.js';

const V0 = V0_ROUTES.map((p) => new RegExp(`^${p.replace(/:[^/]+/g, '[^/]+')}/?$`));

@Controller()
export class OpsController {
  constructor(@Inject(KERNEL) private readonly kernel: V1Services) {}

  @All('{*path}')
  @Public()
  async fallthrough(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(fullUrl(req), 'http://pulsely.invalid');
    const versioned = url.pathname.startsWith('/v1/');
    const contractPath = versioned ? url.pathname.slice('/v1'.length) : url.pathname;
    const template = this.kernel.contract.templateFor(contractPath);
    if (template) {
      setRouteLabel(req, `${method} ${versioned ? '/v1' : ''}${template}`);
      if (!versioned) this.kernel.markDeprecated(res, url.pathname);
      this.kernel.contract.match(method, contractPath); // a known path with another method: throws 405 + Allow
      throw new ProblemError('not-found', `no resource at ${url.pathname}`); // (unreachable: Nest routes every supported method)
    }
    if (url.pathname === '/graphql') {
      setRouteLabel(req, `${method} /graphql`);
      throw new ProblemError('method-not-allowed', `${method} is not supported on /graphql; use POST`, {}, { Allow: 'POST' });
    }
    const op = this.kernel.ops.match(method, url.pathname); // 405 for a known ops path, wrong method
    if (op) {
      setRouteLabel(req, `${method} ${op.meta.template}`);
      return op.run({ req, res, url, params: op.params });
    }
    if (V0.some((re) => re.test(url.pathname))) {
      setRouteLabel(req, `${method} (delegated to v0)`);
      return this.kernel.delegateToV0(req, res, url, requestIdOf(req));
    }
    throw new ProblemError('not-found', `no resource at ${url.pathname}`);
  }
}

@Module({ imports: [PlatformModule], controllers: [OpsController] })
export class OpsModule {}
