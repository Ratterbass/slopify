import { describe, expect, it } from 'vitest';
import { Discovery } from './discovery.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// The minute sweep, with the network stubbed: `up` says which host:port
// answers right now. No /24 is swept, only what is already known.
function sweeper(up: Set<string>) {
  const lists: any[][] = [];
  const d = new Discovery((l) => lists.push(l)) as any;
  d.bonjour = {};
  d.subnets = () => [];
  d.open = async (host: string, port: number) => up.has(`${host}:${port}`);
  return { d, lists };
}
const cast = { id: 'cast:abc', kind: 'cast', name: 'Den TV', model: 'Chromecast', host: '192.168.1.40', port: 8009 };
const castGroup = { id: 'cast:grp', kind: 'cast', name: 'Upstairs', model: 'Google Cast Group', host: '192.168.1.40', port: 32187 };
const air = { id: 'airplay:aabb', kind: 'airplay', name: 'Kitchen', model: 'HomePod', host: '192.168.1.41', port: 7000 };

describe('speakers found by mDNS age out like the rest', () => {
  it('one that went away without a goodbye is gone after two sweeps without an answer', async () => {
    const up = new Set<string>();
    const { d, lists } = sweeper(up);
    for (const x of [cast, castGroup, air]) d.devices.set(x.id, { ...x });
    await d.sweep();
    expect([...d.devices.keys()].sort()).toEqual(['airplay:aabb', 'cast:abc', 'cast:grp']); // one miss: kept
    await d.sweep();
    expect([...d.devices.keys()]).toEqual([]);
    expect(lists.at(-1)).toEqual([]);
  });
  it('one slow to answer once is not dropped, and one that answers stays', async () => {
    const up = new Set(['192.168.1.40:32187']);
    const { d } = sweeper(up);
    for (const x of [cast, castGroup]) d.devices.set(x.id, { ...x });
    await d.sweep();                        // the TV misses one
    up.add('192.168.1.40:8009');
    await d.sweep();                        // and answers again
    up.delete('192.168.1.40:8009');
    await d.sweep();                        // one miss again: still listed
    expect([...d.devices.keys()].sort()).toEqual(['cast:abc', 'cast:grp']);
  });
});

describe('WiiM discovery', () => {
  it('prefers the WiiM UPnP target to its Cast duplicate and only exposes aliases marked as groups', async () => {
    const api = http.createServer((_req, res) => res.end(JSON.stringify({ brandDisplayName: 'Wiim', modelDisplayName: 'Pro', aliases: [
      { id: 'one', name: 'Living room', isGroup: false }, { id: 'party', name: 'Party', isGroup: true },
    ] })));
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const port = (api.address() as AddressInfo).port;
    const changed: any[][] = [];
    const d = new Discovery((speakers) => changed.push(speakers));
    (d as any).address = () => '127.0.0.1';
    d.devices.set('upnp:leader', { id: 'upnp:leader', kind: 'upnp', name: 'Living room', model: 'WiiM Pro', host: '127.0.0.1', port: 49152, avTransport: 'http://127.0.0.1/avt' });
    d.devices.set('cast:leader', { id: 'cast:leader', kind: 'cast', name: 'Living room', model: 'WiiM Pro', host: '127.0.0.1', port: 8009 });
    await (d as any).readLinkplayAliases({ addresses: ['127.0.0.1'], port, txt: { CPath: '/zc' } });
    expect(d.list().some((s) => s.kind === 'cast')).toBe(false);
    expect(d.list()).toContainEqual(expect.objectContaining({ id: 'upnp:leader', kind: 'upnp', linkplay: true }));
    expect(d.list().filter((s) => s.linkplayGroup)).toEqual([expect.objectContaining({ id: 'linkplay-group:127.0.0.1:party', kind: 'upnp', name: 'Party', avTransport: 'http://127.0.0.1/avt' })]);
    await new Promise<void>((resolve, reject) => api.close((e) => e ? reject(e) : resolve()));
  });
});
