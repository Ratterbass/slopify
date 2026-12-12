import net from 'node:net';

export type ProxyConfig = {
  trustedProxies: string[];
  trustedProxyHops: number;
  trustedProxyHeader: 'x-forwarded-for' | 'x-real-ip' | 'cf-connecting-ip';
};

export function normalizeIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let ip = raw.trim().replace(/^\[|\]$/g, '').replace(/%[^%]+$/, '');
  if (net.isIP(ip) === 0) return null;
  ip = ip.toLowerCase();
  // Normalize IPv4-mapped IPv6 so a mapped client is matched as IPv4.
  if (net.isIP(ip) === 6) {
    const n = ipv6Number(ip);
    if (n != null && (n >> 32n) === 0xffffn) return numberIpv4(Number(n & 0xffffffffn));
  }
  return ip;
}

function ipv6Number(ip: string): bigint | null {
  let text = ip.toLowerCase();
  const tail = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) {
    const v4 = tail[1].split('.').map(Number);
    if (v4.some((n) => n > 255)) return null;
    text = `${text.slice(0, -tail[1].length)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const [left, right = ''] = text.split('::');
  const l = left ? left.split(':') : [], r = right ? right.split(':') : [];
  const groups = text.includes('::') ? [...l, ...Array(8 - l.length - r.length).fill('0'), ...r] : l;
  if (groups.length !== 8) return null;
  try { return groups.reduce((n, g) => (n << 16n) | BigInt(`0x${g || '0'}`), 0n); } catch { return null; }
}

function numberIpv4(n: number): string { return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.'); }

function ipNumber(ip: string): { version: 4 | 6; value: bigint } | null {
  const normalized = normalizeIp(ip);
  if (!normalized) return null;
  if (net.isIP(normalized) === 4) return { version: 4, value: normalized.split('.').reduce((n, octet) => (n << 8n) | BigInt(octet), 0n) };
  const value = ipv6Number(normalized);
  return value == null ? null : { version: 6, value };
}

export function isIpInCidr(ip: string, rawCidr: string): boolean {
  const [rawNet, rawPrefix, extra] = rawCidr.trim().split('/');
  if (!rawNet || extra !== undefined) return false;
  const addr = ipNumber(ip), network = ipNumber(rawNet);
  if (!addr || !network || addr.version !== network.version) return false;
  const bits = addr.version === 4 ? 32 : 128;
  const prefix = rawPrefix === undefined ? bits : Number(rawPrefix);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return false;
  const shift = BigInt(bits - prefix);
  return (addr.value >> shift) === (network.value >> shift);
}

export function validateCidrs(value: string): string[] {
  const cidrs = value.split(',').map((x) => x.trim()).filter(Boolean);
  for (const cidr of cidrs) {
    const [ip, prefix, extra] = cidr.split('/');
    const normalized = normalizeIp(ip);
    if (!normalized || extra !== undefined || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > (net.isIP(normalized) === 4 ? 32 : 128)))) {
      throw new Error(`Invalid IP/CIDR: ${cidr}`);
    }
  }
  return cidrs;
}

export const isTrustedProxy = (ip: string, proxies: string[]) => proxies.some((cidr) => isIpInCidr(ip, cidr));

export function resolveClientIp(peerRaw: unknown, headers: Record<string, unknown>, cfg: ProxyConfig): string | null {
  const peer = normalizeIp(peerRaw);
  if (!peer) return null;
  if (!isTrustedProxy(peer, cfg.trustedProxies)) return peer; // ignore spoofable forwarding headers
  const header = String(headers[cfg.trustedProxyHeader] || '');
  if (cfg.trustedProxyHeader !== 'x-forwarded-for') return normalizeIp(header);
  if (!header) return null;
  const chain = header.split(',').map((part) => normalizeIp(part));
  if (chain.some((part) => !part)) return null;
  let skipped = 1; // the TCP peer itself is the first trusted proxy hop
  for (let i = chain.length - 1; i >= 0; i--) {
    const candidate = chain[i]!;
    if (!isTrustedProxy(candidate, cfg.trustedProxies)) return candidate;
    if (skipped >= cfg.trustedProxyHops) return null; // chain ends at an untrusted/unknown proxy
    skipped++;
  }
  return null;
}

export function clientIpOf(req: { socket?: { remoteAddress?: string }; headers: Record<string, unknown> }, cfg: ProxyConfig): string | null {
  return resolveClientIp(req.socket?.remoteAddress, req.headers, cfg);
}

export function requestIp(req: { socket?: { remoteAddress?: string }; headers: Record<string, unknown> }, cfg: ProxyConfig): string {
  return clientIpOf(req, cfg) || normalizeIp(req.socket?.remoteAddress) || 'unknown';
}
