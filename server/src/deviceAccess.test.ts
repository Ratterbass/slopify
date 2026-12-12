import { describe, expect, it } from 'vitest';
import { canAccessServerDeviceAt, getDeviceAccessSettings, saveDeviceAccessSettings, validateDeviceAccessUpdate } from './deviceAccess.js';

function memoryDb() {
  let value: string | undefined;
  return { prepare: () => ({ get: () => value === undefined ? undefined : { v: value }, run: (_key: string, v: string) => { value = v; } }) } as any;
}

describe('server device access policies', () => {
  it('defaults new and existing devices to trusted networks only and matches CIDRs', () => {
    const db = memoryDb();
    expect(getDeviceAccessSettings(db).defaultPolicy).toBe('trusted_networks_only');
    const settings = { ...getDeviceAccessSettings(db), trustedNetworks: ['192.168.10.0/24'] };
    saveDeviceAccessSettings(db, settings);
    expect(canAccessServerDeviceAt(db, '192.168.10.12', { role: 'user' }, 'cast:one')).toBe(true);
    expect(canAccessServerDeviceAt(db, '198.51.100.12', { role: 'user' }, 'cast:one')).toBe(false);
  });
  it('supports everyone, admins_only, and the optional admin network override', () => {
    const db = memoryDb();
    let s = getDeviceAccessSettings(db);
    s = validateDeviceAccessUpdate({ defaultPolicy: 'everyone' }, s, false); saveDeviceAccessSettings(db, s);
    expect(canAccessServerDeviceAt(db, null, { role: 'user' }, 'speaker')).toBe(true);
    s = validateDeviceAccessUpdate({ defaultPolicy: 'admins_only' }, s, false); saveDeviceAccessSettings(db, s);
    expect(canAccessServerDeviceAt(db, null, { role: 'user' }, 'speaker')).toBe(false);
    expect(canAccessServerDeviceAt(db, null, { role: 'admin' }, 'speaker')).toBe(true);
    s = validateDeviceAccessUpdate({ defaultPolicy: 'trusted_networks_only', adminOverride: false, trustedNetworks: '10.4.0.0/16' }, s, false); saveDeviceAccessSettings(db, s);
    expect(canAccessServerDeviceAt(db, null, { role: 'admin' }, 'speaker')).toBe(false);
    expect(canAccessServerDeviceAt(db, '10.4.3.8', { role: 'admin' }, 'speaker')).toBe(true);
  });
  it('allows per-device overrides and rejects invalid networks/policies', () => {
    const db = memoryDb();
    const s = validateDeviceAccessUpdate({ trustedNetworks: '10.0.0.0/8', perDevice: { 'upnp:one': 'everyone' } }, getDeviceAccessSettings(db), false);
    saveDeviceAccessSettings(db, s);
    expect(canAccessServerDeviceAt(db, null, { role: 'user' }, 'upnp:one')).toBe(true);
    expect(canAccessServerDeviceAt(db, null, { role: 'user' }, 'upnp:two')).toBe(false);
    expect(() => validateDeviceAccessUpdate({ trustedNetworks: '10.0.0.0/42' }, s, false)).toThrow();
    expect(() => validateDeviceAccessUpdate({ defaultPolicy: 'sometimes' }, s, false)).toThrow();
    expect(() => validateDeviceAccessUpdate({ trustedNetworks: '10.0.0.0/8' }, s, true)).toThrow(/TRUSTED_NETWORKS/);
  });
});
