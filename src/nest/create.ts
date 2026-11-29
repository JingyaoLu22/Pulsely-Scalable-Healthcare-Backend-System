/**
 * Build the Nest application on an Express instance WE configure (Ch 13's
 * settings), with Nest's own body parser OFF (bodies are read by pipes, after the
 * guards). Returns the app (for app.close(): the container's shutdown hooks) and
 * the plain request listener, served by the same http/https server factory the
 * other transports use (timeouts, TLS, problem+json clientError; ADR-006, ADR-008).
 */
import 'reflect-metadata';
import express from 'express';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { DynamicModule, INestApplication } from '@nestjs/common';
import type { RequestListener } from 'node:http';

export async function createNestApp(root: DynamicModule): Promise<{ app: INestApplication; listener: RequestListener }> {
  const instance = express();
  instance.disable('x-powered-by');
  instance.set('etag', false); // validators are ours (encounter versions), never a hash of whatever we sent
  instance.set('query parser', false); // queries are parsed by strict schemas (pipes), not qs
  // Silent while the container is built: a boot failure (a config error, an unresolved
  // dependency) is reported ONCE by the caller, without Nest's stack trace on top.
  const app = await NestFactory.create(root, new ExpressAdapter(instance), { bodyParser: false, logger: false, abortOnError: false });
  app.useLogger(['error', 'warn']);
  await app.init();
  return { app, listener: (req, res) => instance(req, res) };
}
