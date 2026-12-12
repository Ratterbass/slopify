import { describe, expect, it } from 'vitest';
import { isIpInCidr, normalizeIp, resolveClientIp, validateCidrs } from './proxy.js';

const cfg = { trustedProxies: ['172.20.0.0/16'], trustedProxyHops: 1, trustedProxyHeader: 'x-forwarded-for' as const };

describe('trusted proxy client IP resolution', () => {
  it('uses the peer and ignores forged forwarding from untrusted peers', () => {
    expect(resolveClientIp('198.51.100.8', { 'x-forwarded-for': '10.0.0.5' }, cfg)).toBe('198.51.100.8');
  });
  it('accepts the address appended by the trusted proxy, not a spoofed leftmost value', () => {
    expect(resolveClientIp('172.20.0.4', { 'x-forwarded-for': '203.0.113.99, 198.51.100.17' }, cfg)).toBe('198.51.100.17');
  });
  it('walks trusted proxy hops from the right and fails closed on malformed or incomplete chains', () => {
    expect(resolveClientIp('172.20.0.4', { 'x-forwarded-for': '203.0.113.4, 172.20.0.7' }, { ...cfg, trustedProxyHops: 2 })).toBe('203.0.113.4');
    expect(resolveClientIp('172.20.0.4', { 'x-forwarded-for': '172.20.0.7' }, cfg)).toBeNull();
    expect(resolveClientIp('172.20.0.4', { 'x-forwarded-for': 'not-an-ip' }, cfg)).toBeNull();
  });
  it('supports selected X-Real-IP or explicitly selected Cloudflare headers only behind the proxy', () => {
    expect(resolveClientIp('172.20.0.4', { 'x-real-ip': '192.168.1.9' }, { ...cfg, trustedProxyHeader: 'x-real-ip' })).toBe('192.168.1.9');
    expect(resolveClientIp('172.20.0.4', { 'cf-connecting-ip': '192.168.1.9' }, { ...cfg, trustedProxyHeader: 'cf-connecting-ip' })).toBe('192.168.1.9');
  });
  it('normalizes mapped IPv4 and matches IPv4 and IPv6 CIDRs', () => {
    expect(normalizeIp('::ffff:192.168.1.7')).toBe('192.168.1.7');
    expect(isIpInCidr('::ffff:192.168.1.7', '192.168.1.0/24')).toBe(true);
    expect(isIpInCidr('2001:db8::8', '2001:db8::/32')).toBe(true);
    expect(isIpInCidr('2001:db9::8', '2001:db8::/32')).toBe(false);
    expect(() => validateCidrs('192.168.1.0/33')).toThrow();
    expect(() => validateCidrs('2001:db8::/129')).toThrow();
  });
});
