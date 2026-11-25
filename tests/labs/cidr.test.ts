import { describe, expect, it } from 'vitest';
import { contains, subnet } from '../../labs/ch05/cidr.js';

// These assert the BY-HAND answers written in docs/chapters/chapter-05.md (Exercise 3).
describe('Ch 5 Exercise 3: 10.20.0.0/22 by hand', () => {
  it('range, mask, network, broadcast and usable hosts', () => {
    expect(subnet('10.20.0.0/22')).toEqual({
      cidr: '10.20.0.0/22',
      prefix: 22,
      mask: '255.255.252.0', // 22 one-bits: 8 + 8 + 6 → third octet 11111100 = 252
      network: '10.20.0.0',
      broadcast: '10.20.3.255', // 1024 addresses = 4 × 256 → third octet 0..3
      firstHost: '10.20.0.1',
      lastHost: '10.20.3.254',
      totalAddresses: 1024, // 2^(32−22) = 2^10
      usableHosts: 1022, // minus network and broadcast
    });
  });

  it('which IPs talk directly over the link vs. have to route', () => {
    expect(contains('10.20.0.0/22', '10.20.3.200')).toBe(true); // 3 & 252 = 0 → same network
    expect(contains('10.20.0.0/22', '10.20.2.17')).toBe(true); // 2 & 252 = 0 → same network
    expect(contains('10.20.0.0/22', '10.20.4.10')).toBe(false); // 4 & 252 = 4 → 10.20.4.0/22: route
  });

  it("the book's §3 example: 10.20.4.0/22 spans 10.20.4.0–10.20.7.255 with 1022 usable", () => {
    const s = subnet('10.20.4.0/22');
    expect([s.network, s.broadcast, s.usableHosts]).toEqual(['10.20.4.0', '10.20.7.255', 1022]);
  });

  it('a host address with a prefix normalizes to its network', () => {
    expect(subnet('10.20.5.130/22').network).toBe('10.20.4.0');
  });
});
