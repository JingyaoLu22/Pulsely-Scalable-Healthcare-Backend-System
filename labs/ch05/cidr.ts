/**
 * Ch 5 Exercise 3: IPv4 subnet arithmetic, used to CHECK the by-hand answers
 * in docs/chapters/chapter-05.md (do it by hand first; this only verifies).
 */
export function ipToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    throw new Error(`invalid IPv4 address: ${ip}`);
  }
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

export function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

export interface Subnet {
  cidr: string;
  prefix: number;
  mask: string;
  network: string;
  broadcast: string;
  firstHost: string;
  lastHost: string;
  totalAddresses: number;
  usableHosts: number;
}

export function subnet(cidr: string): Subnet {
  const [ip, prefixText] = cidr.split('/');
  const prefix = Number(prefixText);
  if (!ip || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new Error(`invalid CIDR: ${cidr}`);
  // the first `prefix` bits are the "area code" (network), the rest pick the host
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipToInt(ip) & mask) >>> 0;
  const total = 2 ** (32 - prefix);
  const broadcast = (network + total - 1) >>> 0;
  return {
    cidr,
    prefix,
    mask: intToIp(mask),
    network: intToIp(network),
    broadcast: intToIp(broadcast),
    firstHost: intToIp(prefix >= 31 ? network : network + 1),
    lastHost: intToIp(prefix >= 31 ? broadcast : broadcast - 1),
    totalAddresses: total,
    usableHosts: prefix >= 31 ? total : total - 2, // network + broadcast are reserved
  };
}

/** Same subnet ⇔ the network bits match ⇔ they talk directly over the link, no router. */
export function contains(cidr: string, ip: string): boolean {
  const s = subnet(cidr);
  const mask = ipToInt(s.mask);
  return ((ipToInt(ip) & mask) >>> 0) === ipToInt(s.network);
}
