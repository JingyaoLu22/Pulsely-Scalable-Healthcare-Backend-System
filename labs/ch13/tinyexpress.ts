/**
 * Ch 13 Ex 1: `tinyexpress`. The whole framework, de-magicked: an ordered array
 * of layers and an index-driven `next` that walks it. (Typed; no `any`, no `!`.)
 *
 *   - a layer is (method?, path matcher, handler); routing is CONDITIONAL MIDDLEWARE
 *   - `next` is a closure over `i`: calling it runs stack[i] and advances the pointer
 *   - TWO LANES over one list: `next()` runs the next 3-arg layer, `next(err)` scans
 *     forward for a 4-arg one. ARITY (`fn.length === 4`) is the only type tag.
 *   - a SYNC throw is caught and forwarded; an ASYNC rejection is not (the handler
 *     returned a Promise and nobody holds it): the book's Friday-night hang.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type Req = IncomingMessage & { params?: Record<string, string> };
export type Res = ServerResponse;
export type Next = (err?: unknown) => void;
export type Middleware = (req: Req, res: Res, next: Next) => unknown;
export type ErrorMiddleware = (err: unknown, req: Req, res: Res, next: Next) => unknown;

interface Layer {
  method: string | undefined; // undefined: any method (a `use`)
  match: (path: string) => Record<string, string> | null;
  handle: Middleware | ErrorMiddleware;
}

export function compilePath(path: string): (p: string) => Record<string, string> | null {
  const names: string[] = [];
  const re = new RegExp(`^${path.replace(/:[^/]+/g, (m) => (names.push(m.slice(1)), '([^/]+)'))}/?$`);
  return (p) => {
    const m = re.exec(p);
    return m ? Object.fromEntries(names.map((n, i) => [n, m[i + 1] ?? ''])) : null;
  };
}

const isErrorLayer = (h: Middleware | ErrorMiddleware): h is ErrorMiddleware => h.length === 4; // ARITY is the type tag

export function createApp() {
  const stack: Layer[] = [];
  const add = (method: string | undefined, path: string, handle: Middleware | ErrorMiddleware) => void stack.push({ method, match: compilePath(path), handle });

  const dispatch = (req: Req, res: Res): void => {
    let i = 0;
    const next: Next = (err) => {
      const layer = stack[i++]; // grab the current layer, advance the pointer
      if (!layer) {
        // walked off the end: something must still answer, exactly once
        res.statusCode = err === undefined ? 404 : 500;
        return void res.end(err === undefined ? 'Not Found' : 'Internal Server Error');
      }
      const params = !layer.method || layer.method === req.method ? layer.match((req.url ?? '/').split('?')[0] ?? '/') : null;
      if (params === null) return next(err); // not for this request: keep walking (in the same lane)
      req.params = params;
      if (err !== undefined) return isErrorLayer(layer.handle) ? void layer.handle(err, req, res, next) : next(err); // ERROR lane
      if (isErrorLayer(layer.handle)) return next(); // NORMAL lane skips error handlers
      try {
        void layer.handle(req, res, next); // whatever it RETURNS (a Promise!) is ignored
      } catch (e) {
        next(e); // only a SYNCHRONOUS throw lands here
      }
    };
    next();
  };

  return {
    use: (fn: Middleware | ErrorMiddleware) => add(undefined, '.*', fn),
    get: (p: string, fn: Middleware) => add('GET', p, fn),
    post: (p: string, fn: Middleware) => add('POST', p, fn),
    handler: dispatch,
    listen: (port: number, host: string, cb?: () => void): Server => createServer(dispatch).listen(port, host, cb),
  };
}
