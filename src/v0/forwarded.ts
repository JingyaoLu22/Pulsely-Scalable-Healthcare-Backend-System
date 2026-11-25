/**
 * Who is the real client, and was the original request HTTPS? (Ch 6 §5)
 *
 * Behind a TLS-terminating proxy, the TCP peer is the PROXY, so the app must
 * recover the client's IP and scheme from X-Forwarded-For / X-Forwarded-Proto.
 * Any client can SEND those headers, so they are honoured ONLY when the TCP
 * peer is a proxy we operate ("trust proxy set to the proxy only"). Otherwise a
 * spoofed X-Forwarded-For defeats rate limits and poisons the audit trail of
 * who touched which chart, from where.
 *
 * Algorithm (the same one Express's `trust proxy` uses): start from the TCP
 * peer. While the current hop is trusted, step one entry LEFT in
 * X-Forwarded-For. The first untrusted address is the client. Entries a client
 * prepended itself sit further left and are never reached.
 */

export interface ClientInfo {
  /** Best-known client IP (the TCP peer unless a trusted proxy vouched otherwise). */
  clientIp: string;
  /** Scheme the CLIENT used, per a trusted proxy, else the scheme of this socket. */
  protocol: 'http' | 'https';
  /** The direct TCP peer (for logs: "via"). */
  peerIp: string;
}

/** Strip the IPv4-mapped IPv6 prefix Node reports on dual-stack sockets. */
export function normalizeIp(ip: string | undefined): string {
  if (!ip) return '';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!/^\d{1,3}$/.test(p) || v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** Does `ip` match one trusted entry (an exact IP or an IPv4 CIDR)? */
function matches(ip: string, entry: string): boolean {
  if (!entry.includes('/')) return ip === entry;
  const [base, bitsText] = entry.split('/');
  const bits = Number(bitsText);
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base ?? '');
  if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

export function isTrusted(ip: string, trusted: readonly string[]): boolean {
  return trusted.some((entry) => matches(ip, entry));
}

export function resolveClient(
  rawPeer: string | undefined,
  headers: Record<string, string>,
  socketIsTls: boolean,
  trusted: readonly string[],
): ClientInfo {
  const peerIp = normalizeIp(rawPeer);
  const socketProto = socketIsTls ? 'https' : 'http';
  if (!isTrusted(peerIp, trusted)) {
    // Untrusted peer: its X-Forwarded-* headers are just claims. Ignore them.
    return { clientIp: peerIp, protocol: socketProto, peerIp };
  }

  const chain = (headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((s) => normalizeIp(s.trim()))
    .filter(Boolean);
  let clientIp = peerIp;
  // Walk right-to-left while each hop is one of ours.
  for (let i = chain.length - 1; i >= 0; i--) {
    clientIp = chain[i]!;
    if (!isTrusted(clientIp, trusted)) break;
  }

  // X-Forwarded-Proto from the trusted proxy (first value if it was appended to).
  const xfp = (headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase();
  const protocol = xfp === 'https' || xfp === 'http' ? xfp : socketProto;
  return { clientIp, protocol, peerIp };
}
