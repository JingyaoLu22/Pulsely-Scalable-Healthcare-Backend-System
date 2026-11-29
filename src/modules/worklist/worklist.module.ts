/**
 * WorklistModule (Ch 14, plain-layered: a read projection, ADR-014). The rounding
 * worklist is the Ch 12 GraphQL operation; the handler (parse → validate → cost →
 * execute with request-scoped DataLoaders) is the platform's, mounted here.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Module, Post, Req, Res } from '@nestjs/common';
import { setRouteLabel } from '../../express/app.js';
import type { V1Services } from '../../v1/app.js';
import { Public } from '../../nest/http/route.js';
import { PlatformModule } from '../../nest/platform.module.js';
import { KERNEL } from '../../nest/tokens.js';

@Controller()
export class WorklistController {
  constructor(@Inject(KERNEL) private readonly kernel: V1Services) {}

  @Post('graphql')
  @Public() // the handler authenticates itself and charges the limiter by query complexity (ADR-012a)
  async graphql(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    setRouteLabel(req, 'POST /graphql');
    await this.kernel.graphql(req, res);
  }
}

@Module({ imports: [PlatformModule], controllers: [WorklistController] })
export class WorklistModule {}
