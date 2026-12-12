import type { FastifyRequest } from 'fastify';
import type { DB } from './db.js';
import { config } from './config.js';
import { clientIpOf, isIpInCidr, validateCidrs, type ProxyConfig } from './proxy.js';

export type DevicePolicy = 'trusted_networks_only' | 'everyone' | 'admins_only';
export type DeviceAccessSettings = {
  trustedNetworks: string[];
  defaultPolicy: DevicePolicy;
  adminOverride: boolean;
  perDevice: Record<string, DevicePolicy>;
  noticeDismissed: boolean;
};
const KEY = 'device_access_settings';
const policies = new Set<DevicePolicy>(['trusted_networks_only', 'everyone', 'admins_only']);
export const proxyConfig: ProxyConfig = {
  trustedProxies: config.trustedProxies,
  trustedProxyHops: config.trustedProxyHops,
  trustedProxyHeader: config.trustedProxyHeader,
};

function parseSettings(raw: string | undefined): Partial<DeviceAccessSettings> {
  try { const v = raw ? JSON.parse(raw) : {}; return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
export function getDeviceAccessSettings(db: DB): DeviceAccessSettings {
  const saved = parseSettings((db.prepare('SELECT v FROM kv WHERE k=?').get(KEY) as any)?.v);
  let trustedNetworks = Array.isArray(saved.trustedNetworks) ? saved.trustedNetworks : [];
  if (config.trustedNetworksEnv) trustedNetworks = config.trustedNetworks;
  return {
    trustedNetworks,
    defaultPolicy: policies.has(saved.defaultPolicy as DevicePolicy) ? saved.defaultPolicy! : 'trusted_networks_only',
    adminOverride: saved.adminOverride !== false,
    perDevice: Object.fromEntries(Object.entries(saved.perDevice || {}).filter(([, p]) => policies.has(p as DevicePolicy))) as Record<string, DevicePolicy>,
    noticeDismissed: saved.noticeDismissed === true,
  };
}
export function saveDeviceAccessSettings(db: DB, settings: DeviceAccessSettings) {
  db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(KEY, JSON.stringify(settings));
}
export function validateDeviceAccessUpdate(raw: any, current: DeviceAccessSettings, envLocked: boolean): DeviceAccessSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('settings object required');
  const next = { ...current, perDevice: { ...current.perDevice } };
  if (Object.hasOwn(raw, 'trustedNetworks')) {
    if (envLocked) throw new Error('TRUSTED_NETWORKS is set in the environment and cannot be changed here');
    if (typeof raw.trustedNetworks !== 'string') throw new Error('trustedNetworks must be comma-separated CIDRs');
    next.trustedNetworks = validateCidrs(raw.trustedNetworks);
  }
  if (Object.hasOwn(raw, 'defaultPolicy')) {
    if (!policies.has(raw.defaultPolicy)) throw new Error('invalid device policy');
    next.defaultPolicy = raw.defaultPolicy;
  }
  if (Object.hasOwn(raw, 'adminOverride')) {
    if (typeof raw.adminOverride !== 'boolean') throw new Error('adminOverride must be boolean');
    next.adminOverride = raw.adminOverride;
  }
  if (Object.hasOwn(raw, 'perDevice')) {
    if (!raw.perDevice || typeof raw.perDevice !== 'object' || Array.isArray(raw.perDevice)) throw new Error('perDevice must be an object');
    for (const [id, policy] of Object.entries(raw.perDevice)) {
      if (!id || id.length > 256 || !policies.has(policy as DevicePolicy)) throw new Error('invalid device policy override');
      next.perDevice[id] = policy as DevicePolicy;
    }
  }
  if (raw.noticeDismissed === true) next.noticeDismissed = true;
  return next;
}

export function resolvedClientIp(req: FastifyRequest): string | null { return clientIpOf(req, proxyConfig); }
export function clientIsTrustedNetwork(ip: string | null, settings: DeviceAccessSettings): boolean {
  return !!ip && settings.trustedNetworks.some((cidr) => isIpInCidr(ip, cidr));
}
export function canAccessServerDevice(db: DB, req: FastifyRequest, user: { role?: string } | null | undefined, id: string): boolean {
  return canAccessServerDeviceAt(db, resolvedClientIp(req), user, id);
}
export function canAccessServerDeviceAt(db: DB, ip: string | null, user: { role?: string } | null | undefined, id: string): boolean {
  const settings = getDeviceAccessSettings(db);
  const policy = settings.perDevice[id] || settings.defaultPolicy;
  const admin = user?.role === 'admin';
  if (policy === 'everyone') return true;
  if (policy === 'admins_only') return admin;
  if (admin && settings.adminOverride) return true;
  return clientIsTrustedNetwork(ip, settings);
}

