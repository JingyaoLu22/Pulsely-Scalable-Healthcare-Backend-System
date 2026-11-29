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
import { errorStack } from '../lib/errors.js';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import { problemTypeForStatus } from '../lib/problem.js';
import { HttpError, isHeadComplete, problemResponse, serializeResponse, tryParseRequest, type ParserLimits } from './http1.js';
import type { Handler } from './app.js';
import { resolveClient } from './forwarded.js';

/** A correlation id we accept from upstream: short, and safe to echo into headers and logs. */
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

export interface ServerOptions extends ParserLimits {
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  keepAliveTimeoutMs: number;
  /**
   * After we hang up (send FIN), how long to wait for the peer to close its
   * side before destroying the socket. Without this bound, a peer that never
   * closes, or keeps streaming after a 413, pins an fd forever (Ch 3).
   */
  lingerMs: number;
  /**
   * Honour socket.write() === false (Ch 5): stop answering/reading pipelined
   * requests until 'drain'. `false` reproduces the pre-Ch 5 behaviour (buffer
   * every response in process memory) for the before/after experiment.
   */
  respectBackpressure: boolean;
  /**
   * Ch 6: serve TLS on this listener. This is for the RE-ENCRYPTED internal
   * hop (edge proxy → v0, ADR-006). The PUBLIC edge terminates TLS in the
   * proxy, never in this process.
   */
  tls?: { key: Buffer; cert: Buffer };
  /**
   * Ch 6: IPs/CIDRs of proxies we operate. X-Forwarded-For/-Proto are honoured
   * ONLY when the TCP peer is one of these ("trust proxy = the proxy only").
   */
  trustedProxies: readonly string[];
  log: (line: string) => void;
}

export const DEFAULT_OPTIONS: ServerOptions = {
  maxHeaderBytes: 16 * 1024,
  maxBodyBytes: 1024 * 1024,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  lingerMs: 2_000,
  respectBackpressure: true,
  trustedProxies: [],
  log: (line) => console.log(line),
};

export interface PulselyServer {
  server: net.Server;
  /** Currently open connection sockets (Ch 2 §5: expose this, a leak shows up here first). */
  openConnections(): number;
  /**
   * Ch 3 Exercise 5 (graceful shutdown, previewed; Ch 8 owns the full policy):
   * stop accepting, close idle keep-alive connections now, let in-flight
   * requests finish (answered with `Connection: close`), and resolve once every
   * connection is gone. The caller is responsible for the drain DEADLINE.
   */
  beginDrain(): Promise<void>;
}

/** What the server needs to know about each live connection in order to drain it. */
interface ConnectionControl {
  /** True when no request is in progress (between requests, or nothing sent yet). */
  isIdle(): boolean;
  close(): void;
}

export function createServer(app: Handler, overrides: Partial<ServerOptions> = {}): PulselyServer {
  const options: ServerOptions = { ...DEFAULT_OPTIONS, ...overrides };
  const connections = new Set<ConnectionControl>();
  let draining = false;
  let listenerClosed = false;
  let onDrained: (() => void) | undefined;
  // Drained = listening socket closed AND our own connection set is empty.
  // (server.close()'s callback alone is not enough: Node decrements its
  // internal counter in the socket's _destroy, one tick BEFORE the public
  // 'close' event where our set shrinks, so the two briefly disagree.)
  const checkDrained = () => {
    if (draining && listenerClosed && connections.size === 0) onDrained?.();
  };

  // The callback IS the accept-loop body: one call per accepted connection.
  const onConnection = (socket: net.Socket) => {
    const peer = `${socket.remoteAddress}:${socket.remotePort}`;
    const control = handleConnection(socket, app, options, peer, () => draining);
    connections.add(control);
    options.log(`[accept] ${peer} (open=${connections.size})`);
    socket.once('close', () => {
      connections.delete(control);
      options.log(`[close]  ${peer} (open=${connections.size})`);
      checkDrained();
    });
  };

  // With TLS, the "connection" we hand to the framer is the DECRYPTED stream:
  // a TLSSocket is a Duplex just like net.Socket, so nothing above changes.
  // handshakeTimeout bounds a client that opens TCP and never finishes the TLS
  // handshake (slowloris, one layer down; Node's default is 120 s).
  const server: net.Server = options.tls
    ? tls.createServer(
        {
          key: options.tls.key,
          cert: options.tls.cert,
          minVersion: 'TLSv1.2',
          ALPNProtocols: ['http/1.1'], // v0 speaks HTTP/1.1 only
          handshakeTimeout: options.headersTimeoutMs > 0 ? options.headersTimeoutMs : 120_000,
        },
        onConnection,
      )
    : net.createServer(onConnection);
  if (options.tls) {
    server.on('tlsClientError', (err: Error, socket: tls.TLSSocket) =>
      options.log(`[tls-error] ${socket.remoteAddress}:${socket.remotePort} ${err.message}`),
    );
  }

  return {
    server,
    openConnections: () => connections.size,
    beginDrain() {
      draining = true;
      const done = new Promise<void>((resolve) => (onDrained = resolve));
      // server.close() stops accept() immediately: the listening socket is
      // closed, so a replacement process can bind the port while we drain.
      server.close(() => {
        listenerClosed = true;
        checkDrained();
      });
      for (const c of connections) if (c.isIdle()) c.close();
      options.log(`[drain]  stopped accepting; ${connections.size} connection(s) still open`);
      return done;
    },
  };
}

function handleConnection(
  socket: net.Socket,
  app: Handler,
  options: ServerOptions,
  peer: string,
  isDraining: () => boolean,
): ConnectionControl {
  const isTls = socket instanceof tls.TLSSocket;
  let buffer: Buffer = Buffer.alloc(0); // bytes received but not yet framed into a request
  let closing = false; // once true, no more requests are read from this socket

  let headersTimer: NodeJS.Timeout | undefined;
  let requestTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let lingerTimer: NodeJS.Timeout | undefined;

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

  /**
   * The ONE way this server hangs up: send FIN (optionally after a final
   * response), stop processing requests, and bound how long we wait for the
   * peer's FIN (a bounded "lingering close").
   * `stopReading` is for rejections mid-upload: don't keep reading (and
   * allocating Buffers for) a body we have already refused. TCP flow control
   * then pushes back on the sender.
   */
  const hangUp = (finalResponse?: Buffer, stopReading = false) => {
    if (closing) return;
    closing = true;
    clearAllTimers();
    if (stopReading) socket.pause();
    if (finalResponse) socket.end(finalResponse);
    else socket.end();
    lingerTimer = setTimeout(() => socket.destroy(), options.lingerMs);
  };

  /** Close the conversation with a final error response. We can't resync after this. */
  const failAndClose = (status: number, message: string) => {
    if (closing) return;
    options.log(`[reject] ${peer} ${status} ${message}`);
    hangUp(serializeResponse(problemResponse(problemTypeForStatus(status), message), { keepAlive: false }), true);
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
          hangUp();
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

  // Output backpressure (Ch 5): true while the client isn't reading our
  // responses fast enough (socket.write() returned false).
  let awaitingDrain = false;

  /** Pull as many COMPLETE requests off the buffer as it holds, answering each in order. */
  const drain = () => {
    while (!closing && !awaitingDrain) {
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
      // Who really asked, and over which scheme? Trust X-Forwarded-* only from our proxies.
      const client = resolveClient(socket.remoteAddress, request.headers, isTls, options.trustedProxies);
      // Correlation id (Ch 10): adopt a well-formed one from upstream (Envoy sets
      // x-request-id at the edge), else mint one. Echoed on every response and used
      // as the `instance` of any problem document, so a screenshot names the log line.
      const inbound = request.headers['x-request-id'] ?? '';
      const requestId = REQUEST_ID.test(inbound) ? inbound : randomUUID();
      let response;
      try {
        response = app(request, { clientIp: client.clientIp, protocol: client.protocol, requestId });
      } catch (err) {
        options.log(`[error]  ${peer} ${requestId} handler threw: ${errorStack(err)}`); // details to the LOG…
        response = problemResponse('internal', 'An unexpected error occurred.', { instance: requestId }); // …never to the client
      }
      response = { ...response, headers: { ...response.headers, 'X-Request-Id': requestId } };
      options.log(
        `[req]    ${peer} ${request.method} ${request.target} → ${response.status} client=${client.clientIp} proto=${client.protocol}`,
      );

      // While draining, finish this request but tell the client we're hanging up.
      const keepAlive = request.keepAlive && !isDraining();
      const flushed = socket.write(serializeResponse(response, { keepAlive }));
      if (!keepAlive) {
        // The client asked to hang up (or spoke HTTP/1.0). We are the ACTIVE
        // closer, so this side's socket will pass through TIME_WAIT (Ch 2 §3).
        hangUp();
        return;
      }
      if (!flushed && options.respectBackpressure) {
        // BACKPRESSURE (Ch 5 §6): write() returned false, so the kernel send
        // buffer is full because the client is not reading (TCP flow control:
        // its receive window is closed). Producing more responses would only
        // pile them up in OUR memory. So stop: don't answer more pipelined
        // requests, and stop READING new ones (pause), which lets TCP push the
        // back-pressure all the way to the client. Resume on 'drain'. A client
        // that never drains is cut off by the request timer (armed below,
        // because unanswered requests remain buffered).
        awaitingDrain = true;
        socket.pause();
        socket.once('drain', () => {
          awaitingDrain = false;
          if (closing) return;
          socket.resume();
          drain();
        });
        break;
      }
    }
    armTimers();
  };

  socket.on('data', (chunk: Buffer) => {
    if (closing) return; // we've decided to hang up; ignore anything more
    // Any byte means the connection is no longer idle. (Bug found in Ch 3
    // Ex 3: a request that arrived and completed within ONE data event never
    // went through the "in progress" branch of armTimers, so the idle timer
    // armed after the FIRST response kept running and killed busy keep-alive
    // connections exactly keepAliveTimeoutMs after their first request.)
    clearTimeout(idleTimer);
    idleTimer = undefined;
    // A 'data' event is an arbitrary slice of the stream: half a header,
    // 1.5 requests, a single byte. Accumulate, then frame.
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    drain();
  });

  socket.on('end', () => {
    // The peer half-closed (FIN). Whatever is buffered can never complete.
    hangUp();
  });

  // A client RST (ECONNRESET) is normal network weather. Without this handler
  // the unhandled 'error' event would crash the WHOLE process (Ch 2 §6).
  socket.on('error', (err) => options.log(`[sockerr] ${peer} ${err.message}`));
  socket.on('close', () => {
    clearAllTimers();
    clearTimeout(lingerTimer);
  });

  armTimers(); // a fresh connection with no bytes yet is "idle"

  return {
    isIdle: () => !closing && buffer.length === 0,
    close: () => hangUp(),
  };
}
