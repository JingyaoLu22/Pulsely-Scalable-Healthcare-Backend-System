/**
 * Pulsely v0: the server as a process (Ch 2).
 *
 * `net.createServer` gives us the accept loop as an EVENT: Node calls our
 * callback once per accepted connection socket. Everything above the raw bytes
 * (framing, keep-alive, timeouts, responses) is ours.
 *
 * Protections (Ch 2 Exercise 4; §5 "the defaults are wait forever"):
 *  - maxHeaderBytes / maxBodyBytes: checked in the parser BEFORE buffering.
 *  - headersTimeoutMs: the whole head must arrive within N ms of the request's
 *    FIRST byte. It is NOT reset per byte. A timer that resets on every byte
 *    would let slowloris (one byte every few seconds) live forever.
 *  - requestTimeoutMs: head + body must complete within N ms of the first byte
 *    (catches the "Content-Length larger than the body" hang).
 *  - keepAliveTimeoutMs: an idle kept-alive connection (no request in progress)
 *    is closed after N ms, so idle clients don't hold file descriptors forever.
 * Any timeout set to 0 is DISABLED. That is how the "before" behaviour of the
 * break-it exercise stays reproducible.
 */
import net from 'node:net';
import { HttpError, isHeadComplete, json, serializeResponse, tryParseRequest, type ParserLimits } from './http1.js';
import type { Handler } from './app.js';

export interface ServerOptions extends ParserLimits {
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  keepAliveTimeoutMs: number;
  log: (line: string) => void;
}

export const DEFAULT_OPTIONS: ServerOptions = {
  maxHeaderBytes: 16 * 1024,
  maxBodyBytes: 1024 * 1024,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  log: (line) => console.log(line),
};

export interface PulselyServer {
  server: net.Server;
  /** Currently open connection sockets (Ch 2 §5: expose this, a leak shows up here first). */
  openConnections(): number;
}

export function createServer(app: Handler, overrides: Partial<ServerOptions> = {}): PulselyServer {
  const options: ServerOptions = { ...DEFAULT_OPTIONS, ...overrides };
  let open = 0;

  // The callback IS the accept-loop body: one call per accepted connection.
  const server = net.createServer((socket) => {
    open++;
    const peer = `${socket.remoteAddress}:${socket.remotePort}`;
    options.log(`[accept] ${peer} (open=${open})`);
    socket.once('close', () => {
      open--;
      options.log(`[close]  ${peer} (open=${open})`);
    });
    handleConnection(socket, app, options, peer);
  });

  return { server, openConnections: () => open };
}

function handleConnection(socket: net.Socket, app: Handler, options: ServerOptions, peer: string): void {
  let buffer: Buffer = Buffer.alloc(0); // bytes received but not yet framed into a request
  let closing = false; // once true, no more requests are read from this socket

  let headersTimer: NodeJS.Timeout | undefined;
  let requestTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;

  const clearRequestTimers = () => {
    clearTimeout(headersTimer);
    clearTimeout(requestTimer);
    headersTimer = requestTimer = undefined;
  };
  const clearAllTimers = () => {
    clearRequestTimers();
    clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  /** Close the conversation with a final response. We can't resync after this. */
  const failAndClose = (status: number, message: string) => {
    if (closing) return;
    closing = true;
    clearAllTimers();
    options.log(`[reject] ${peer} ${status} ${message}`);
    socket.end(serializeResponse(json(status, { error: message }), { keepAlive: false }));
  };

  /** Re-evaluate which timers should be running for the current state. */
  const armTimers = () => {
    if (closing) return;
    if (buffer.length === 0) {
      // Between requests: only the idle (keep-alive) timer runs.
      clearRequestTimers();
      if (!idleTimer && options.keepAliveTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          options.log(`[idle]   ${peer} keep-alive timeout, closing`);
          closing = true;
          socket.end();
        }, options.keepAliveTimeoutMs);
      }
      return;
    }
    // A request is in progress. Its clocks start at its FIRST byte and are
    // never reset by further bytes (that's the slowloris defense).
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (!requestTimer && options.requestTimeoutMs > 0) {
      requestTimer = setTimeout(() => failAndClose(408, 'request not completed in time'), options.requestTimeoutMs);
    }
    if (isHeadComplete(buffer)) {
      clearTimeout(headersTimer);
    } else if (!headersTimer && options.headersTimeoutMs > 0) {
      headersTimer = setTimeout(() => failAndClose(408, 'request headers not received in time'), options.headersTimeoutMs);
    }
  };

  /** Pull as many COMPLETE requests off the buffer as it holds, answering each in order. */
  const drain = () => {
    while (!closing) {
      let frame;
      try {
        frame = tryParseRequest(buffer, options);
      } catch (err) {
        if (err instanceof HttpError) return failAndClose(err.status, err.message);
        throw err;
      }
      if (frame === null) break; // incomplete: wait for more bytes

      buffer = buffer.subarray(frame.totalBytes); // consume EXACTLY this request's bytes
      clearRequestTimers(); // this request is done; the next one's clocks start fresh

      const { request } = frame;
      let response;
      try {
        response = app(request);
      } catch (err) {
        options.log(`[error]  ${peer} handler threw: ${(err as Error).stack ?? err}`);
        response = json(500, { error: 'internal error' });
      }
      options.log(`[req]    ${peer} ${request.method} ${request.target} → ${response.status}`);

      const keepAlive = request.keepAlive;
      socket.write(serializeResponse(response, { keepAlive }));
      if (!keepAlive) {
        // The client asked to hang up (or spoke HTTP/1.0). We are the ACTIVE
        // closer, so this side's socket will pass through TIME_WAIT (Ch 2 §3).
        closing = true;
        clearAllTimers();
        socket.end();
        return;
      }
    }
    armTimers();
  };

  socket.on('data', (chunk: Buffer) => {
    if (closing) return; // we've decided to hang up; ignore anything more
    // A 'data' event is an arbitrary slice of the stream: half a header,
    // 1.5 requests, a single byte. Accumulate, then frame.
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    drain();
  });

  socket.on('end', () => {
    // The peer half-closed (FIN). Whatever is buffered can never complete.
    clearAllTimers();
    if (!closing) {
      closing = true;
      socket.end();
    }
  });

  // A client RST (ECONNRESET) is normal network weather. Without this handler
  // the unhandled 'error' event would crash the WHOLE process (Ch 2 §6).
  socket.on('error', (err) => options.log(`[sockerr] ${peer} ${err.message}`));
  socket.on('close', clearAllTimers);

  armTimers(); // a fresh connection with no bytes yet is "idle"
}
