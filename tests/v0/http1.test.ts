import { describe, expect, it } from 'vitest';
import { HttpError, serializeResponse, tryParseRequest, json } from '../../src/v0/http1.js';

const b = (s: string) => Buffer.from(s, 'latin1');
const LIMITS = { maxHeaderBytes: 1024, maxBodyBytes: 64 };

function expectHttpError(fn: () => unknown, status: number) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(status);
    return;
  }
  throw new Error(`expected HttpError ${status}, nothing was thrown`);
}

describe('tryParseRequest: framing', () => {
  it('returns null until the head (CRLFCRLF) has fully arrived', () => {
    expect(tryParseRequest(b('GET / HTTP/1.1\r\nHost: x\r\n'), LIMITS)).toBeNull();
    expect(tryParseRequest(b('GET / HTTP/1.1\r\nHost: x\r\n\r'), LIMITS)).toBeNull();
  });

  it('parses the request line, path, query and case-insensitive headers', () => {
    const frame = tryParseRequest(b('GET /patients/p-1?full=1 HTTP/1.1\r\nHOST: api\r\nX-Request-Id: abc\r\n\r\n'), LIMITS)!;
    expect(frame.request).toMatchObject({ method: 'GET', path: '/patients/p-1', query: 'full=1', version: 'HTTP/1.1' });
    expect(frame.request.headers['host']).toBe('api');
    expect(frame.request.headers['x-request-id']).toBe('abc');
  });

  it('waits for exactly Content-Length body bytes, then reports the exact footprint', () => {
    const head = 'POST /v HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\n';
    expect(tryParseRequest(b(head + 'abcd'), LIMITS)).toBeNull(); // one byte short: wait
    const frame = tryParseRequest(b(head + 'abcdeGET / HTTP/1.1'), LIMITS)!;
    expect(frame.request.body.toString()).toBe('abcde');
    expect(frame.totalBytes).toBe(head.length + 5); // the trailing pipelined bytes are NOT consumed
  });

  it('frames a request delivered one byte at a time (arbitrary data-event slicing)', () => {
    const wire = b('POST /v HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc');
    let buf = Buffer.alloc(0);
    let frame = null;
    for (let i = 0; i < wire.length; i++) {
      buf = Buffer.concat([buf, wire.subarray(i, i + 1)]);
      frame = tryParseRequest(buf, LIMITS);
      if (i < wire.length - 1) expect(frame).toBeNull();
    }
    expect(frame!.request.body.toString()).toBe('abc');
  });

  it('frames two pipelined requests from one buffer, in order', () => {
    let buf = b('GET /a HTTP/1.1\r\nHost: x\r\n\r\nGET /b HTTP/1.1\r\nHost: x\r\n\r\n');
    const first = tryParseRequest(buf, LIMITS)!;
    buf = buf.subarray(first.totalBytes);
    const second = tryParseRequest(buf, LIMITS)!;
    expect([first.request.path, second.request.path]).toEqual(['/a', '/b']);
    expect(buf.subarray(second.totalBytes).length).toBe(0);
  });

  it('measures the body in BYTES: a UTF-8 body with accents is framed exactly', () => {
    const body = JSON.stringify({ name: 'José Muñoz' });
    const bytes = Buffer.byteLength(body, 'utf8');
    expect(body.length).toBe(21); // UTF-16 code units: the wrong number for the wire
    expect(bytes).toBe(23); // é and ñ are 2 bytes each in UTF-8
    const wire = Buffer.concat([b(`POST /v HTTP/1.1\r\nHost: x\r\nContent-Length: ${bytes}\r\n\r\n`), Buffer.from(body, 'utf8')]);
    const frame = tryParseRequest(wire, LIMITS)!;
    expect(JSON.parse(frame.request.body.toString('utf8'))).toEqual({ name: 'José Muñoz' });
  });
});

describe('tryParseRequest: keep-alive semantics', () => {
  it('HTTP/1.1 is persistent unless Connection: close', () => {
    expect(tryParseRequest(b('GET / HTTP/1.1\r\nHost: x\r\n\r\n'), LIMITS)!.request.keepAlive).toBe(true);
    expect(tryParseRequest(b('GET / HTTP/1.1\r\nHost: x\r\nConnection: Close\r\n\r\n'), LIMITS)!.request.keepAlive).toBe(false);
  });
  it('HTTP/1.0 closes unless Connection: keep-alive', () => {
    expect(tryParseRequest(b('GET / HTTP/1.0\r\n\r\n'), LIMITS)!.request.keepAlive).toBe(false);
    expect(tryParseRequest(b('GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n'), LIMITS)!.request.keepAlive).toBe(true);
  });
});

describe('tryParseRequest: strictness (reject, never guess)', () => {
  it('rejects ambiguous framing: Transfer-Encoding AND Content-Length (smuggling vector)', () => {
    expectHttpError(() => tryParseRequest(b('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n'), LIMITS), 400);
  });
  it('rejects conflicting duplicate Content-Length, tolerates identical duplicates', () => {
    expectHttpError(() => tryParseRequest(b('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nContent-Length: 5\r\n\r\nabcde'), LIMITS), 400);
    const ok = tryParseRequest(b('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\ncontent-length: 2\r\n\r\nhi'), LIMITS)!;
    expect(ok.request.body.toString()).toBe('hi');
  });
  it('answers 501 to Transfer-Encoding (v0 implements only Content-Length framing)', () => {
    expectHttpError(() => tryParseRequest(b('POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n'), LIMITS), 501);
  });
  it('rejects non-numeric Content-Length', () => {
    expectHttpError(() => tryParseRequest(b('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: -1\r\n\r\n'), LIMITS), 400);
    expectHttpError(() => tryParseRequest(b('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1, 1\r\n\r\n'), LIMITS), 400);
  });
  it('rejects a declared body over the cap BEFORE any body bytes arrive (413)', () => {
    expectHttpError(() => tryParseRequest(b('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 5000000000\r\n\r\n'), LIMITS), 413);
  });
  it('rejects an oversized head even before it is complete (431)', () => {
    expectHttpError(() => tryParseRequest(b('GET / HTTP/1.1\r\nX-Big: ' + 'a'.repeat(2000)), LIMITS), 431);
  });
  it('rejects malformed request lines and unsupported versions', () => {
    expectHttpError(() => tryParseRequest(b('GET  / HTTP/1.1\r\nHost: x\r\n\r\n'), LIMITS), 400); // double space
    expectHttpError(() => tryParseRequest(b('GET /\r\nHost: x\r\n\r\n'), LIMITS), 400);
    expectHttpError(() => tryParseRequest(b('GET http://evil/ HTTP/1.1\r\nHost: x\r\n\r\n'), LIMITS), 400);
    expectHttpError(() => tryParseRequest(b('GET / HTTP/2.0\r\nHost: x\r\n\r\n'), LIMITS), 505);
  });
  it('rejects whitespace before the colon, obs-fold, bare LF, and a missing Host', () => {
    expectHttpError(() => tryParseRequest(b('GET / HTTP/1.1\r\nHost : x\r\n\r\n'), LIMITS), 400);
    expectHttpError(() => tryParseRequest(b('GET / HTTP/1.1\r\nHost: x\r\nX-A: 1\r\n  folded\r\n\r\n'), LIMITS), 400);
    expectHttpError(() => tryParseRequest(b('GET / HTTP/1.1\r\nHost: x\nX-Smuggle: 1\r\n\r\n'), LIMITS), 400);
    expectHttpError(() => tryParseRequest(b('GET / HTTP/1.1\r\nAccept: */*\r\n\r\n'), LIMITS), 400);
    expectHttpError(() => tryParseRequest(b('GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n'), LIMITS), 400);
  });
});

describe('serializeResponse', () => {
  it('writes CRLF lines, a blank line, and a BYTE-accurate Content-Length', () => {
    const wire = serializeResponse(json(200, { name: 'José Muñoz' }), { keepAlive: true, now: new Date(0) });
    const text = wire.toString('latin1');
    const [head, ...rest] = text.split('\r\n\r\n');
    expect(head).toBe(
      'HTTP/1.1 200 OK\r\nDate: Thu, 01 Jan 1970 00:00:00 GMT\r\nContent-Type: application/json\r\nContent-Length: 23\r\nConnection: keep-alive',
    );
    expect(Buffer.from(rest.join('\r\n\r\n'), 'latin1').length).toBe(23);
  });
  it('refuses header values containing CR/LF (response splitting) and handler-set framing headers', () => {
    expect(() => serializeResponse({ status: 200, headers: { 'X-A': 'ok\r\nSet-Cookie: pwned=1' } }, { keepAlive: true })).toThrow();
    expect(() => serializeResponse({ status: 200, headers: { 'content-length': '999' } }, { keepAlive: true })).toThrow();
  });
});
