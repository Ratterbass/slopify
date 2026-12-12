import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import { applyEvent, emptySession, positionNow, registerSession, WS_MAX_PAYLOAD } from './session.js';
import { Discovery } from './speakers/discovery.js';

describe('session reconciliation', () => {
  it('newest event wins; older ones are rejected', () => {
    const s = emptySession();
    expect(applyEvent(s, { type: 'queue', ts: 1000, queue: ['a', 'b', 'c'], index: 0 }, 'c1', 1000).changed).toBe(true);
    expect(s.active).toBe('c1'); expect(s.trackId).toBe('a'); expect(s.playing).toBe(true);
    expect(applyEvent(s, { type: 'pause', ts: 3000, positionMs: 2000 }, 'c2', 3000).changed).toBe(true);
    expect(s.playing).toBe(false); expect(s.positionMs).toBe(2000);
    // an offline client's action from t=2000 arrives late: rejected
    expect(applyEvent(s, { type: 'next', ts: 2000 }, 'c1', 3500)).toEqual({ changed: false, reason: 'stale' });
    expect(s.trackId).toBe('a');
  });
  it('interpolates the position from the anchor while playing', () => {
    const s = emptySession();
    applyEvent(s, { type: 'queue', ts: 1000, queue: ['a'], index: 0, positionMs: 0 }, 'c1', 1000);
    expect(positionNow(s, 4000)).toBe(3000);
    applyEvent(s, { type: 'pause', ts: 4000 }, 'c1', 4000);
    expect(positionNow(s, 9000)).toBe(3000);
    applyEvent(s, { type: 'seek', ts: 9000, positionMs: 60000 }, 'c1', 9000);
    applyEvent(s, { type: 'play', ts: 9500 }, 'c1', 9500);
    expect(positionNow(s, 10500)).toBe(61000);
  });
  it('progress only counts from the active client and never rewinds a newer action', () => {
    const s = emptySession();
    applyEvent(s, { type: 'queue', ts: 1000, queue: ['a', 'b'], index: 0 }, 'c1', 1000);
    expect(applyEvent(s, { type: 'progress', ts: 1500, positionMs: 500 }, 'c2', 1500).changed).toBe(false);
    expect(applyEvent(s, { type: 'progress', ts: 1500, positionMs: 500 }, 'c1', 1500).changed).toBe(true);
    applyEvent(s, { type: 'seek', ts: 2000, positionMs: 30000 }, 'c2', 2000);
    expect(applyEvent(s, { type: 'progress', ts: 1900, positionMs: 900 }, 'c1', 2100).changed).toBe(false);
    expect(s.positionMs).toBe(30000);
  });
  it('uses the queue occurrence ID when two entries reference the same track', () => {
    const s = emptySession();
    applyEvent(s, { type: 'queue', ts: 1000, queue: ['a', 'a'], index: 0 }, 'c1', 1000);
    s.queueItems = [{ Id: 'a', _entryId: 'occurrence-1' }, { Id: 'a', _entryId: 'occurrence-2' }] as any;
    applyEvent(s, { type: 'progress', ts: 1500, trackId: 'a', entryId: 'occurrence-2', queueIndex: 1 }, 'c1', 1500);
    expect(s.index).toBe(1);
  });
  it('next/previous walk the queue; previous restarts after 3 s', () => {
    const s = emptySession();
    applyEvent(s, { type: 'queue', ts: 1, queue: ['a', 'b', 'c'], index: 1 }, 'c1', 1);
    applyEvent(s, { type: 'next', ts: 2 }, 'c1', 2); expect(s.trackId).toBe('c');
    applyEvent(s, { type: 'next', ts: 3 }, 'c1', 3); expect(s.trackId).toBe('a'); // wraps
    applyEvent(s, { type: 'previous', ts: 4, positionMs: 5000 }, 'c1', 4); expect(s.trackId).toBe('a'); expect(s.positionMs).toBe(0);
    applyEvent(s, { type: 'previous', ts: 5, positionMs: 1000 }, 'c1', 5); expect(s.trackId).toBe('a'); // at index 0: stays
  });
});

describe('ws client ids across accounts', () => {
  // Two accounts, no library: just enough db for userByToken and the kv reads.
  const users: Record<string, any> = { tokA: { id: 'uA', name: 'A', role: 'user' }, tokB: { id: 'uB', name: 'B', role: 'user' } };
  const db = { prepare: (sql: string) => ({ get: (...args: any[]) => (sql.includes('FROM tokens t JOIN users') ? users[args[0] as string] : undefined), all: () => [], run: () => {} }) } as any;
  let app: any; let port = 0;
  beforeAll(async () => {
    app = Fastify();
    app.decorate('requireUser', (_req: any, _reply: any, done: any) => done());
    await app.register(websocket, { options: { maxPayload: WS_MAX_PAYLOAD } });
    registerSession(app, db);
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as any).port;
  });
  afterAll(async () => { await app.close(); });
  const hello = async (token: string, clientId: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    await new Promise((r) => ws.on('open', r));
    const got = new Promise<any>((resolve) => ws.on('message', (d: any) => { const m = JSON.parse(String(d)); if (m.type === 'hello-ok') resolve(m); }));
    let closed = false; ws.on('close', () => { closed = true; });
    ws.send(JSON.stringify({ type: 'hello', token, clientId, instance: `i_${token}`, kind: 'web' }));
    return { ws, ok: await got, closed: () => closed };
  };
  it('junk frames before or after sign-in never throw (an uncaught throw stopped the whole server)', async () => {
    const errs: any[] = []; const onErr = (e: any) => errs.push(e);
    process.on('uncaughtException', onErr);
    try {
      const raw = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
      await new Promise((r) => raw.on('open', r));
      for (const f of ['null', '5', '"x"', '[]', JSON.stringify({ type: 'hello', token: true }), JSON.stringify({ type: 'hello', token: {} }), JSON.stringify({ type: 'hello', token: 'x'.repeat(5000) })]) raw.send(f);
      await new Promise((r) => setTimeout(r, 150));
      const ok = await hello('tokA', 'c_junk_1');
      for (const f of ['null', '7', JSON.stringify({ type: 'nowplaying', nowPlaying: 'x' }), JSON.stringify({ type: 'queue', queue: 'x' }), JSON.stringify({ type: 'command', to: {}, command: null })]) ok.ws.send(f);
      await new Promise((r) => setTimeout(r, 150));
      expect(errs).toEqual([]);
      expect(ok.closed()).toBe(false);
      raw.terminate(); ok.ws.terminate();
    } finally { process.off('uncaughtException', onErr); }
  });
  it('acknowledges command delivery and reports a missing target', async () => {
    const source = await hello('tokA', 'c_command_source');
    const target = await hello('tokA', 'c_command_target');
    const delivered: any[] = []; const rejected: any[] = [];
    target.ws.on('message', (d: any) => delivered.push(JSON.parse(String(d))));
    source.ws.on('message', (d: any) => rejected.push(JSON.parse(String(d))));
    source.ws.send(JSON.stringify({ type: 'command', to: 'c_command_target', requestId: 'queue-op-1', command: { action: 'queueClear' } }));
    for (let i = 0; i < 20 && !rejected.some((m) => m.type === 'command-ack'); i++) await new Promise((r) => setTimeout(r, 10));
    expect(delivered.some((m) => m.type === 'command' && m.command?.action === 'queueClear')).toBe(true);
    expect(rejected.find((m) => m.type === 'command-ack')).toEqual({ type: 'command-ack', requestId: 'queue-op-1', status: 'accepted' });
    source.ws.send(JSON.stringify({ type: 'command', to: 'c_missing_target', requestId: 'queue-op-2', command: { action: 'queueClear' } }));
    for (let i = 0; i < 20 && !rejected.some((m) => m.requestId === 'queue-op-2'); i++) await new Promise((r) => setTimeout(r, 10));
    expect(rejected.find((m) => m.requestId === 'queue-op-2')).toEqual({ type: 'command-ack', requestId: 'queue-op-2', status: 'unavailable' });
    source.ws.terminate(); target.ws.terminate();
  });
  it('sleep timer: every device hears it, it pauses the one playing when it runs out, and it can be turned off', async () => {
    const laptop = await hello('tokA', 'c_sleep_laptop');
    const atLaptop: any[] = []; laptop.ws.on('message', (d: any) => atLaptop.push(JSON.parse(String(d))));
    const phone = await hello('tokA', 'c_sleep_phone');
    const atPhone: any[] = []; phone.ws.on('message', (d: any) => atPhone.push(JSON.parse(String(d))));
    laptop.ws.send(JSON.stringify({ type: 'nowplaying', nowPlaying: { itemId: 't1', title: 'T', playing: true, position: 10 } }));
    await new Promise((r) => setTimeout(r, 50));
    // Set from the phone (a remote), 0.005 min = 300 ms.
    phone.ws.send(JSON.stringify({ type: 'sleep', minutes: 0.005 }));
    await new Promise((r) => setTimeout(r, 100));
    expect(atLaptop.filter((m) => m.type === 'sleep').at(-1)?.sleep?.at).toBeGreaterThan(Date.now());
    expect(atPhone.filter((m) => m.type === 'sleep').at(-1)?.sleep?.endOfTrack).toBe(false);
    // A device joining now learns it too.
    const late = await hello('tokA', 'c_sleep_late');
    expect(late.ok.sleep?.at).toBeGreaterThan(Date.now());
    await new Promise((r) => setTimeout(r, 400));
    // The laptop (playing) is told to pause; nobody else is; everyone hears it is off.
    expect(atLaptop.filter((m) => m.type === 'command' && m.command?.action === 'setPlaying' && m.command.playing === false).length).toBe(1);
    expect(atPhone.filter((m) => m.type === 'command')).toEqual([]);
    expect(atPhone.filter((m) => m.type === 'sleep').at(-1)?.sleep).toBeNull();
    // Turned off before it fires: no pause.
    atLaptop.length = 0;
    laptop.ws.send(JSON.stringify({ type: 'nowplaying', nowPlaying: { itemId: 't1', title: 'T', playing: true, position: 11 } }));
    phone.ws.send(JSON.stringify({ type: 'sleep', minutes: 0.005 }));
    await new Promise((r) => setTimeout(r, 50));
    phone.ws.send(JSON.stringify({ type: 'sleep', off: true }));
    await new Promise((r) => setTimeout(r, 400));
    expect(atLaptop.filter((m) => m.type === 'command')).toEqual([]);
    // End of track: stored and announced; the player itself honours it.
    phone.ws.send(JSON.stringify({ type: 'sleep', endOfTrack: true }));
    await new Promise((r) => setTimeout(r, 50));
    expect(atLaptop.filter((m) => m.type === 'sleep').at(-1)?.sleep).toEqual({ at: null, endOfTrack: true });
    laptop.ws.send(JSON.stringify({ type: 'sleep', off: true, done: true }));
    await new Promise((r) => setTimeout(r, 50));
    expect(atPhone.filter((m) => m.type === 'sleep').at(-1)?.sleep).toBeNull();
    laptop.ws.terminate(); phone.ws.terminate(); late.ws.terminate();
  });
  it('a long queue (3,000 songs is over 1 MiB) reaches the other devices instead of closing the socket', async () => {
    const phone = await hello('tokA', 'c_bigq_phone');
    const laptop = await hello('tokA', 'c_bigq_laptop');
    const seen: any[] = []; laptop.ws.on('message', (d: any) => seen.push(JSON.parse(String(d))));
    const queue = Array.from({ length: 3000 }, (_, i) => ({
      Id: `t${i}`, Name: `Song number ${i} with a title of ordinary length`, Artists: ['Some Artist', 'Another Artist'], AlbumArtist: 'Some Artist',
      Album: `Album ${i % 50} (Deluxe Edition)`, AlbumId: `al${i % 50}`, RunTimeTicks: 2400000000,
      ArtistItems: [{ Id: `ar${i % 90}`, Name: 'Some Artist' }], AlbumArtists: [{ Id: `ar${i % 90}`, Name: 'Some Artist' }],
      UserData: { IsFavorite: false }, _queued: false, _gain: null,
    }));
    const frame = JSON.stringify({ type: 'queue', queue });
    expect(frame.length).toBeGreaterThan(1024 * 1024);
    phone.ws.send(frame);
    for (let i = 0; i < 100 && !seen.some((m) => m.type === 'queue'); i++) await new Promise((r) => setTimeout(r, 50));
    expect(seen.find((m) => m.type === 'queue')?.queue?.length).toBe(3000);
    expect(phone.closed()).toBe(false);
    phone.ws.terminate(); laptop.ws.terminate();
  });
  it('another account cannot take over a connected client id', async () => {
    const a = await hello('tokA', 'c_crossacct1');
    const b = await hello('tokB', 'c_crossacct1');
    await new Promise((r) => setTimeout(r, 100));
    expect(a.ok.clientId).toBe('c_crossacct1');
    expect(b.ok.clientId).not.toBe('c_crossacct1'); // the id was taken: suffixed instead
    expect(a.closed()).toBe(false);                 // and the holder was not evicted
    a.ws.terminate(); b.ws.terminate();
  });
  it('a BluOS player a desktop reports by its mDNS name is not offered a second time', async () => {
    const desk = await hello('tokA', 'c_blu_desk');
    const phone = await hello('tokA', 'c_blu_phone');
    const seen: any[] = []; phone.ws.on('message', (d: any) => seen.push(JSON.parse(String(d))));
    desk.ws.send(JSON.stringify({ type: 'devices', devices: [
      { id: 'bluos:192.168.1.60', name: 'POWERNODE EDGE', kind: 'bluos' },
      { id: 'bluos:POWERNODEEDGE-C878.local', name: 'POWERNODE EDGE', kind: 'bluos' },
      { id: 'cast:abc', name: 'Den TV', kind: 'cast' },
    ] }));
    await new Promise((r) => setTimeout(r, 150));
    const lan = seen.filter((m) => m.type === 'roster').at(-1)?.lanDevices.filter((d: any) => d.viaClient === 'c_blu_desk').map((d: any) => d.id);
    expect(lan).toEqual(['bluos:192.168.1.60', 'cast:abc']);
    desk.ws.terminate(); phone.ws.terminate();
  });
  it('sanitizes reported devices and caps roster update frequency', async () => {
    const desk = await hello('tokA', 'c_device_validation');
    const phone = await hello('tokA', 'c_device_validation_peer');
    const seen: any[] = []; phone.ws.on('message', (d: any) => seen.push(JSON.parse(String(d))));
    desk.ws.send(JSON.stringify({ type: 'devices', devices: [
      { id: 'cast:good', name: 'Living room', kind: 'cast', host: '192.168.1.25', port: 8009, url: 'http://127.0.0.1/admin' },
      { id: 'cast:bad-host', name: 'Bad', kind: 'cast', host: 'http://127.0.0.1' },
      { id: 'cast:good', name: 'Duplicate', kind: 'cast' },
    ] }));
    await new Promise((r) => setTimeout(r, 100));
    let rows = seen.filter((m) => m.type === 'roster').at(-1)?.lanDevices.filter((d: any) => d.viaClient === 'c_device_validation');
    expect(rows).toEqual([
      expect.objectContaining({ id: 'cast:good', name: 'Living room', host: '192.168.1.25', port: 8009 }),
      // An invalid host is stripped; the device may still be usable by its ID.
      expect.objectContaining({ id: 'cast:bad-host', name: 'Bad' }),
    ]);
    expect(rows[1]).not.toHaveProperty('host');
    expect(rows[1]).not.toHaveProperty('port');
    expect(JSON.stringify(rows)).not.toContain('127.0.0.1');
    seen.length = 0;
    desk.ws.send(JSON.stringify({ type: 'devices', devices: [{ id: 'cast:second', name: 'Second', kind: 'cast' }] }));
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.filter((m) => m.type === 'roster')).toHaveLength(0); // burst update is dropped
    await new Promise((r) => setTimeout(r, 200)); // let the roster rate limit expire
    desk.ws.send(JSON.stringify({ type: 'devices', devices: [{ id: 'cast:second', name: 'Second', kind: 'cast' }] }));
    await new Promise((r) => setTimeout(r, 100));
    rows = seen.filter((m) => m.type === 'roster').at(-1)?.lanDevices.filter((d: any) => d.viaClient === 'c_device_validation');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('cast:second');
    desk.ws.terminate(); phone.ws.terminate();
  });
  it('a device that closes while holding the session does not pause the one still playing', async () => {
    const laptop = await hello('tokA', 'c_laptop_1');
    const seen: any[] = []; laptop.ws.on('message', (d: any) => seen.push(JSON.parse(String(d))));
    const phone = await hello('tokA', 'c_phone_1');
    // The laptop makes the sound...
    laptop.ws.send(JSON.stringify({ type: 'nowplaying', nowPlaying: { itemId: 't1', title: 'T', playing: true, position: 10 } }));
    // ...while the phone holds the session (a claim that never reached it, a stale tap).
    phone.ws.send(JSON.stringify({ type: 'claim' }));
    await new Promise((r) => setTimeout(r, 100));
    seen.length = 0;
    phone.ws.terminate();
    await new Promise((r) => setTimeout(r, 200));
    expect(seen.filter((m) => m.type === 'session' && m.nowPlaying?.playing === false)).toEqual([]);
    expect(seen.filter((m) => m.type === 'roster').at(-1)?.activeClientId).toBe('c_laptop_1');
    laptop.ws.terminate();
  });
  // The phone app moving between its home and main address (iOS API.md §20.8). Its audio is
  // local and plays on through the move. Closing the old socket first is a disconnect of the
  // active client: every other device is told the session paused (the live log's "iPhone
  // disconnected while active; session paused" between two "came back" lines). The new socket
  // saying hello while the old one is still open is a reconnect: swapped in silently.
  it('an active phone moving address pauses nothing when its new socket is in before the old one closes', async () => {
    const laptop = await hello('tokA', 'c_laptop_mv');
    const seen: any[] = []; laptop.ws.on('message', (d: any) => seen.push(JSON.parse(String(d))));
    const first = await hello('tokA', 'c_phone_mv');
    first.ws.send(JSON.stringify({ type: 'claim' }));
    first.ws.send(JSON.stringify({ type: 'nowplaying', nowPlaying: { itemId: 't1', title: 'T', playing: true, position: 10 } }));
    await new Promise((r) => setTimeout(r, 100));
    const paused = () => seen.filter((m) => m.type === 'session' && m.nowPlaying?.playing === false);
    // Close first, then reconnect: the session pauses for the laptop.
    seen.length = 0;
    first.ws.close();
    await new Promise((r) => setTimeout(r, 100));
    const second = await hello('tokA', 'c_phone_mv');
    second.ws.send(JSON.stringify({ type: 'claim', reassert: true, ago: 1000 }));
    await new Promise((r) => setTimeout(r, 100));
    expect(paused().length).toBe(1);
    // New socket first, old one closed after its hello-ok: no pause, the phone stays active.
    second.ws.send(JSON.stringify({ type: 'nowplaying', nowPlaying: { itemId: 't1', title: 'T', playing: true, position: 12 } }));
    await new Promise((r) => setTimeout(r, 100));
    seen.length = 0;
    const third = await hello('tokA', 'c_phone_mv');
    third.ws.send(JSON.stringify({ type: 'claim', reassert: true, ago: 1000 }));
    second.ws.close();
    await new Promise((r) => setTimeout(r, 150));
    expect(paused()).toEqual([]);
    expect(seen.filter((m) => m.type === 'roster').at(-1)?.activeClientId).toBe('c_phone_mv');
    expect(seen.filter((m) => m.type === 'command' && m.command?.action === 'yield').length).toBeGreaterThan(0);
    laptop.ws.terminate(); third.ws.terminate();
  });
  it('a device coming back with an older press yields to the one that pressed play since; a newer press takes over', async () => {
    const phone = await hello('tokA', 'c_phone_2');
    phone.ws.send(JSON.stringify({ type: 'claim' }));
    await new Promise((r) => setTimeout(r, 50));
    // The phone locks and drops off; the laptop takes the session meanwhile.
    phone.ws.terminate();
    const laptop = await hello('tokA', 'c_laptop_2');
    const atLaptop: any[] = []; laptop.ws.on('message', (d: any) => atLaptop.push(JSON.parse(String(d))));
    laptop.ws.send(JSON.stringify({ type: 'claim' }));
    await new Promise((r) => setTimeout(r, 50));
    // The phone reconnects and re-asserts the claim it still remembers: a
    // press from 5 s ago, before the laptop's.
    const back = await hello('tokA', 'c_phone_2');
    const atPhone: any[] = []; back.ws.on('message', (d: any) => atPhone.push(JSON.parse(String(d))));
    back.ws.send(JSON.stringify({ type: 'claim', reassert: true, ago: 5000 }));
    await new Promise((r) => setTimeout(r, 150));
    expect(atLaptop.filter((m) => m.type === 'command' && m.command?.action === 'yield')).toEqual([]);
    expect(atPhone.some((m) => m.type === 'command' && m.command?.action === 'yield')).toBe(true);
    expect(atLaptop.filter((m) => m.type === 'roster').at(-1)?.activeClientId).toBe('c_laptop_2');
    // Play pressed on the phone (with no connection) AFTER the laptop's press:
    // on reconnect the phone takes the session and the laptop is told to stop.
    atLaptop.length = 0; atPhone.length = 0;
    back.ws.send(JSON.stringify({ type: 'claim', reassert: true, ago: 0 }));
    await new Promise((r) => setTimeout(r, 150));
    expect(atLaptop.some((m) => m.type === 'command' && m.command?.action === 'yield')).toBe(true);
    expect(atPhone.filter((m) => m.type === 'command' && m.command?.action === 'yield')).toEqual([]);
    expect(atLaptop.filter((m) => m.type === 'roster').at(-1)?.activeClientId).toBe('c_phone_2');
    // The laptop presses play again: latest press wins, back and forth.
    laptop.ws.send(JSON.stringify({ type: 'claim' }));
    await new Promise((r) => setTimeout(r, 100));
    expect(atLaptop.filter((m) => m.type === 'roster').at(-1)?.activeClientId).toBe('c_laptop_2');
    // With nobody else holding it, a re-assert still takes the session (server restart, own reconnect).
    laptop.ws.terminate();
    await new Promise((r) => setTimeout(r, 100));
    back.ws.send(JSON.stringify({ type: 'claim', reassert: true }));
    await new Promise((r) => setTimeout(r, 100));
    expect(atPhone.filter((m) => m.type === 'roster').at(-1)?.activeClientId).toBe('c_phone_2');
    back.ws.terminate();
  });
});

describe('who drives a speaker', () => {
  // 11-04: the desktop connected before anyone else, its copy of the Node came
  // first in the roster, and the phone's Node ran through the desktop's window.
  const node = { id: 'bluos:192.168.1.77', kind: 'bluos', name: 'NODE', host: '192.168.1.77', port: 11000 };
  let deviceSettings = JSON.stringify({ defaultPolicy: 'everyone' });
  let groupSettings = '[]';
  const db = { prepare: (sql: string) => ({ get: (...args: any[]) => (sql.includes('FROM tokens t JOIN users') && args[0] === 'tok' ? { id: 'u', name: 'U', role: 'user' } : args[0] === 'device_access_settings' ? { v: deviceSettings } : args[0] === 'speaker_groups' ? { v: groupSettings } : undefined), all: () => [], run: (...args: any[]) => { if (args[0] === 'device_access_settings') deviceSettings = args[1]; else if (args[0] === 'speaker_groups') groupSettings = args[1]; } }) } as any;
  let app: any; let port = 0;
  beforeAll(async () => {
    vi.spyOn(Discovery.prototype, 'list').mockReturnValue([node] as any);
    vi.spyOn(Discovery.prototype, 'get').mockImplementation((id) => id === node.id ? node as any : undefined);
    vi.spyOn(Discovery.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(Discovery.prototype, 'stop').mockImplementation(() => {});
    app = Fastify();
    app.decorate('requireUser', (req: any, _reply: any, done: any) => { req.user = { id: 'u', role: 'user', name: 'U' }; done(); });
    app.decorate('requireAdmin', (req: any, _reply: any, done: any) => { req.user = { id: 'u', role: 'admin', name: 'U' }; done(); });
    await app.register(websocket, { options: { maxPayload: WS_MAX_PAYLOAD } });
    registerSession(app, db, { speakers: true } as any);
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as any).port;
  });
  afterAll(async () => { await app.close(); vi.restoreAllMocks(); });
  const hello = async (clientId: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    await new Promise((r) => ws.on('open', r));
    const seen: any[] = []; ws.on('message', (d: any) => seen.push(JSON.parse(String(d))));
    ws.send(JSON.stringify({ type: 'hello', token: 'tok', clientId, instance: 'i', kind: 'web' }));
    await new Promise((r) => setTimeout(r, 100));
    return { ws, seen };
  };
  it('a speaker the server sees is the server\'s, even with a desktop that connected first', async () => {
    deviceSettings = JSON.stringify({ defaultPolicy: 'everyone' });
    const desk = await hello('c_first_desk');
    const phone = await hello('c_then_phone');
    desk.ws.send(JSON.stringify({ type: 'devices', devices: [{ id: node.id, name: 'NODE', kind: 'bluos' }, { id: 'bluos:192.168.1.78', name: 'ONLY THE DESK SEES ME', kind: 'bluos' }] }));
    await new Promise((r) => setTimeout(r, 150));
    const lan = phone.seen.filter((m) => m.type === 'roster').at(-1)?.lanDevices ?? [];
    expect(lan.filter((x: any) => x.name === node.name).map((x: any) => x.viaClient)).toEqual(['server:u']);
    expect(lan.find((x: any) => x.id === 'bluos:192.168.1.78')?.viaClient).toBe('c_first_desk');
    desk.ws.terminate(); phone.ws.terminate();
  });
  it('hides trusted-only server devices and rejects their WebSocket commands by default', async () => {
    deviceSettings = JSON.stringify({ defaultPolicy: 'trusted_networks_only', trustedNetworks: [], adminOverride: true });
    const desk = await hello('c_remote_desk');
    const phone = await hello('c_remote_phone');
    desk.ws.send(JSON.stringify({ type: 'command', to: 'server:u', requestId: 'denied-device-1', command: { action: 'pause', deviceId: node.id } }));
    await new Promise((r) => setTimeout(r, 100));
    const rosters = phone.seen.filter((m) => m.type === 'roster');
    expect(rosters.at(-1)?.lanDevices.some((d: any) => d.name === node.name || d.host === node.host || d.id === node.id)).toBe(false);
    expect(desk.seen.some((m) => m.type === 'device-error')).toBe(true);
    expect(desk.seen.find((m) => m.type === 'command-ack' && m.requestId === 'denied-device-1')).toEqual({ type: 'command-ack', requestId: 'denied-device-1', status: 'denied' });
    expect(JSON.stringify(desk.seen.filter((m) => m.type === 'device-error'))).not.toContain(node.id);
    const denied = await app.inject({ method: 'POST', url: `/api/speakers/${encodeURIComponent(node.id)}/control`, payload: { action: 'pause' } });
    const unknown = await app.inject({ method: 'POST', url: '/api/speakers/bluos%3A192.168.1.99/control', payload: { action: 'pause' } });
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).toEqual(unknown.json());
    expect(denied.json()).toEqual({ error: 'not found' });
    desk.ws.terminate(); phone.ws.terminate();
  });
  it('filters group listings and rejects group controls when any member is hidden', async () => {
    deviceSettings = JSON.stringify({ defaultPolicy: 'trusted_networks_only', trustedNetworks: [], adminOverride: true });
    groupSettings = JSON.stringify([[node.id, 'bluos:192.168.1.78']]);
    const listed = await app.inject({ method: 'GET', url: '/api/speakers/groups' });
    expect(listed.json()).toEqual({ groups: [] });
    const join = await app.inject({ method: 'POST', url: '/api/speakers/groups', payload: { leader: node.id, members: ['bluos:192.168.1.78'] } });
    const clear = await app.inject({ method: 'POST', url: '/api/speakers/groups/clear', payload: {} });
    const unjoin = await app.inject({ method: 'POST', url: '/api/speakers/groups/unjoin', payload: { speaker: node.id } });
    expect([join, clear, unjoin].map((r) => [r.statusCode, r.json()])).toEqual([
      [404, { error: 'not found' }], [404, { error: 'not found' }], [404, { error: 'not found' }],
    ]);
    groupSettings = '[]';
  });
  it('pushes a filtered roster immediately when an administrator changes policy', async () => {
    deviceSettings = JSON.stringify({ defaultPolicy: 'everyone' });
    groupSettings = '[]';
    const desk = await hello('c_policy_desk');
    const phone = await hello('c_policy_phone');
    expect(phone.seen.filter((m) => m.type === 'roster').at(-1)?.lanDevices.some((d: any) => d.name === node.name)).toBe(true);
    await app.inject({ method: 'PUT', url: '/api/admin/device-access', payload: { defaultPolicy: 'trusted_networks_only', trustedNetworks: '' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(phone.seen.filter((m) => m.type === 'roster').at(-1)?.lanDevices.some((d: any) => d.name === node.name)).toBe(false);
    desk.ws.terminate(); phone.ws.terminate();
  });
});

describe('one box, one entry', () => {
  // The desktop names a Cast device its own way (its mDNS fqdn, or its address
  // when the TXT id is missing); the same box at the same address and port is
  // the server's, once. (Its own account: the session's clients outlive an app.)
  const tv = { id: 'cast:3f2a', kind: 'cast', name: 'Den TV', model: 'Chromecast', host: '192.168.1.80', port: 8009 };
  const db = { prepare: (sql: string) => ({ get: (...args: any[]) => (sql.includes('FROM tokens t JOIN users') && args[0] === 'tok-box' ? { id: 'u-box', name: 'U', role: 'user' } : args[0] === 'device_access_settings' ? { v: JSON.stringify({ defaultPolicy: 'everyone' }) } : undefined), all: () => [], run: () => {} }) } as any;
  let app: any; let port = 0;
  beforeAll(async () => {
    vi.spyOn(Discovery.prototype, 'list').mockReturnValue([tv] as any);
    vi.spyOn(Discovery.prototype, 'get').mockImplementation((id) => id === tv.id ? tv as any : undefined);
    vi.spyOn(Discovery.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(Discovery.prototype, 'stop').mockImplementation(() => {});
    app = Fastify();
    app.decorate('requireUser', (_req: any, _reply: any, done: any) => done());
    await app.register(websocket, { options: { maxPayload: WS_MAX_PAYLOAD } });
    registerSession(app, db, { speakers: true } as any);
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as any).port;
  });
  afterAll(async () => { await app.close(); vi.restoreAllMocks(); });
  const hello = async (clientId: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    await new Promise((r) => ws.on('open', r));
    const seen: any[] = []; ws.on('message', (d: any) => seen.push(JSON.parse(String(d))));
    ws.send(JSON.stringify({ type: 'hello', token: 'tok-box', clientId, instance: 'i', kind: 'web' }));
    await new Promise((r) => setTimeout(r, 100));
    return { ws, seen };
  };
  it('a Cast device the desktop names differently is still listed once, as the server\'s', async () => {
    const desk = await hello('c_cast_desk');
    const phone = await hello('c_cast_phone');
    desk.ws.send(JSON.stringify({ type: 'devices', devices: [
      { id: 'cast:Chromecast-3f2a._googlecast._tcp.local', kind: 'cast', name: 'Den TV', host: tv.host, port: 8009 },
      // A Cast group on the same TV that the server does not list: the desktop's to offer.
      { id: 'cast:Upstairs._googlecast._tcp.local', kind: 'cast', name: 'Upstairs', host: tv.host, port: 32187 },
    ] }));
    await new Promise((r) => setTimeout(r, 150));
    const lan = phone.seen.filter((m) => m.type === 'roster').at(-1)?.lanDevices ?? [];
    expect(lan.filter((x: any) => x.name === 'Den TV').map((x: any) => x.viaClient)).toEqual(['server:u-box']);
    expect(lan.filter((x: any) => x.name === 'Upstairs').map((x: any) => x.viaClient)).toEqual(['c_cast_desk']);
    desk.ws.terminate(); phone.ws.terminate();
  });
});
