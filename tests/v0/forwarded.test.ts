import { describe, expect, it } from 'vitest';
import { resolveClient } from '../../src/v0/forwarded.js';

const PROXY = '10.60.0.2';
const TRUSTED = [PROXY];

describe('resolveClient: trust X-Forwarded-* only from our proxy (Ch 6 §5)', () => {
  it('direct client (untrusted peer): forwarded headers are IGNORED, so spoofing does nothing', () => {
    const r = resolveClient('203.0.113.50', { 'x-forwarded-for': '1.2.3.4', 'x-forwarded-proto': 'https' }, false, TRUSTED);
    expect(r).toEqual({ clientIp: '203.0.113.50', protocol: 'http', peerIp: '203.0.113.50' });
  });

  it('via our proxy: the client IP and scheme come from the headers the proxy set', () => {
    const r = resolveClient(PROXY, { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https' }, true, TRUSTED);
    expect(r).toEqual({ clientIp: '198.51.100.7', protocol: 'https', peerIp: PROXY });
  });

  it('a client that PREPENDS a fake address cannot win: we take the rightmost untrusted hop', () => {
    // client sent "X-Forwarded-For: 6.6.6.6"; our proxy appended the real peer
    const r = resolveClient(PROXY, { 'x-forwarded-for': '6.6.6.6, 198.51.100.7' }, true, TRUSTED);
    expect(r.clientIp).toBe('198.51.100.7');
  });

  it('chains of OUR proxies (CIDR) are walked through to the first outsider', () => {
    const r = resolveClient('10.60.0.9', { 'x-forwarded-for': '198.51.100.7, 10.60.0.3' }, false, ['10.60.0.0/24']);
    expect(r.clientIp).toBe('198.51.100.7');
  });

  it('IPv4-mapped IPv6 peers are normalized; garbage X-Forwarded-Proto falls back to the socket', () => {
    const r = resolveClient(`::ffff:${PROXY}`, { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'gopher' }, true, TRUSTED);
    expect(r).toEqual({ clientIp: '198.51.100.7', protocol: 'https', peerIp: PROXY });
  });

  it('a trusted proxy that sent no X-Forwarded-For: the client is the proxy itself', () => {
    expect(resolveClient(PROXY, {}, false, TRUSTED).clientIp).toBe(PROXY);
  });
});
