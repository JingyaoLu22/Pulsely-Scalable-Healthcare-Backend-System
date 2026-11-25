/**
 * A raw TCP test client: it writes exact bytes and frames responses by hand,
 * using the same Content-Length rule as the server.
 */
import net from 'node:net';

export interface RawResponse {
  status: number;
  reason: string;
  headers: Record<string, string>;
  body: Buffer;
  text: string;
}

export class RawClient {
  private buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  closed = false;
  closedAt: number | undefined;

  private constructor(readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.wake();
    });
    socket.on('close', () => {
      this.closed = true;
      this.closedAt = Date.now();
      this.wake();
    });
    socket.on('error', () => {
      /* resets are expected in some tests */
    });
  }

  static connect(port: number, host = '127.0.0.1'): Promise<RawClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, host, () => resolve(new RawClient(socket)));
      socket.once('error', reject);
    });
  }

  write(data: string | Buffer): Promise<void> {
    return new Promise((resolve, reject) => this.socket.write(data, (err) => (err ? reject(err) : resolve())));
  }

  /** Read and frame exactly one response. Rejects on timeout or if the socket closes first. */
  async readResponse(timeoutMs = 2000): Promise<RawResponse> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const parsed = this.tryFrame();
      if (parsed) return parsed;
      if (this.closed) throw new Error(`socket closed before a full response (buffered: ${JSON.stringify(this.buffer.toString('latin1'))})`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('timed out waiting for response');
      await this.waitForActivity(remaining);
    }
  }

  /** Resolve when the server closes the connection; returns how long we waited. */
  async waitForClose(timeoutMs: number): Promise<number> {
    const start = Date.now();
    while (!this.closed) {
      const remaining = start + timeoutMs - Date.now();
      if (remaining <= 0) throw new Error(`socket still open after ${timeoutMs} ms`);
      await this.waitForActivity(remaining);
    }
    return Date.now() - start;
  }

  /** Bytes received that were not framed into a response. */
  leftover(): Buffer {
    return this.buffer;
  }

  destroy(): void {
    this.socket.destroy();
  }

  private tryFrame(): RawResponse | null {
    const headEnd = this.buffer.indexOf('\r\n\r\n');
    if (headEnd === -1) return null;
    const lines = this.buffer.subarray(0, headEnd).toString('latin1').split('\r\n');
    const statusLine = lines[0] ?? '';
    const m = /^HTTP\/1\.[01] (\d{3}) (.*)$/.exec(statusLine);
    if (!m) throw new Error(`bad status line: ${JSON.stringify(statusLine)}`);
    const headers: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const i = line.indexOf(':');
      headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
    }
    const length = Number(headers['content-length'] ?? 0);
    const bodyStart = headEnd + 4;
    if (this.buffer.length - bodyStart < length) return null;
    const body = Buffer.from(this.buffer.subarray(bodyStart, bodyStart + length));
    this.buffer = this.buffer.subarray(bodyStart + length);
    return { status: Number(m[1]), reason: m[2] ?? '', headers, body, text: body.toString('utf8') };
  }

  private waitForActivity(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.waiters.push(done);
    });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }
}

export function get(path: string, extraHeaders = ''): string {
  return `GET ${path} HTTP/1.1\r\nHost: test\r\n${extraHeaders}\r\n`;
}

export function post(path: string, body: string, extraHeaders = ''): string {
  const bytes = Buffer.byteLength(body, 'utf8');
  return `POST ${path} HTTP/1.1\r\nHost: test\r\nContent-Type: application/json\r\nContent-Length: ${bytes}\r\n${extraHeaders}\r\n${body}`;
}
