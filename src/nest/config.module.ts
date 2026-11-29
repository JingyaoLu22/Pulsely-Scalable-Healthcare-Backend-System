/**
 * ConfigModule (Ch 14 Ex 4): the environment is parsed ONCE, at container build,
 * against the zod schema (src/v1/env.ts). A bad or missing value is an EnvError
 * thrown while the container is being built: the process never reaches `listen`
 * (main.ts exits 78). No business code reads process.env; it injects CONFIG.
 */
import { Global, Module, type DynamicModule } from '@nestjs/common';
import { parseEnv, type Config } from '../v1/env.js';
import { CONFIG } from './tokens.js';

@Global()
@Module({})
export class ConfigModule {
  static forRoot(env: NodeJS.ProcessEnv = process.env): DynamicModule {
    return { module: ConfigModule, providers: [{ provide: CONFIG, useFactory: (): Config => parseEnv(env) }], exports: [CONFIG] };
  }
}
