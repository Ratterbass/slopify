// The server owns each account's session: what is playing, where, the
// queue, the clock. Every client of the account keeps one WebSocket here
// (/api/ws): it announces itself, reports what it is playing (the ACTIVE
// client is the one making sound; the rest mirror it), publishes its queue
// and the speakers it can reach, and routes commands to whichever client is
// active. Positions are anchored to the server clock, so a client that comes
// back after a gap gets the position as it is now, and the newest event
// wins over anything an offline client sends late (applyEvent).
//
// The remembered session (last track, queue, position) is persisted, so a
// fresh client with nothing local shows what was playing last even when no
// other client is around.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { isReplay, playTracker } from './playEvents.js';
import { z } from 'zod';
import type { DB } from './db.js';
import { userByToken } from './auth.js';
import { token as newToken } from './ids.js';
import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { Discovery, lanAddress } from './speakers/discovery.js';
import { airplayConfig, AirPlayPairing, findBinary } from './speakers/airplay.js';
import { linkedGroups, ServerPlayer } from './speakers/player.js';
import { boundTransfer } from './libraryShuffle.js';
import { BluOSTransport } from './speakers/transports.js';
import { speakerGroups } from './speakers/groups.js';
import { SpeakerStates } from './speakers/state.js';
import { auditEvent } from './audit.js';
import { canAccessServerDeviceAt, clientIsTrustedNetwork, getDeviceAccessSettings, saveDeviceAccessSettings, validateDeviceAccessUpdate } from './deviceAccess.js';
import { clientIpOf, normalizeIp } from './proxy.js';
import { config } from './config.js';
import { playSrc } from './playsrc.js';

export type Device = { id: string; name: string; kind: string } | null;
export type Session = {
  rev: number; active: string | null; trackId: string | null; queue: string[]; index: number; playing: boolean;
  positionMs: number; anchorAt: number; device: Device; lastEventTs: number; updatedAt: number;
  // When play was pressed on the active client (server clock): a client
  // coming back with a press from before this yields, one from after takes over.
  claimedAt?: number;
  // What the active client last reported (title, art, volume...), for mirrors; and its queue rows.
  nowPlaying: any; queueItems: any[];
};
type Client = { id: string; uid: string; name: string; kind: string; role?: string; form?: string | null; ip?: string | null; auditReq?: FastifyRequest; send: (obj: unknown) => void; close: () => void; net: string; lastSeen: number; canPlay: boolean; devices: any[]; nowPlaying: any; queue: any[] | null; _listen?: { id: string; pos: number; since: number | null; logged: boolean }; _lastWarmFor?: string; _lastDiag?: number; _lastDeviceDenied?: number; _lastDevicesAt?: number; _lastNowPlayingAt?: number; player?: ServerPlayer; instance?: string | null; open?: () => boolean; token?: string; kick?: (code: number, reason: string) => void };

// Device reports are display/control metadata from another client, never a
// destination for server-side network requests. Whitelist the small contract
// used by pickers and deduplication so a client cannot inject URLs or arbitrary
// fields into other sessions' rosters.
function safeReportedHost(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 253 || value.trim() !== value) return undefined;
  const host = value.replace(/^\[|\]$/g, '');
  if (isIP(host)) return host;
  const labels = host.split('.');
  if (!host || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return undefined;
  return host;
}
function sanitizeReportedDevices(value: unknown): any[] {
  if (!Array.isArray(value)) return [];
  const out: any[] = [];
  const seen = new Set<string>();
  for (const raw of value.slice(0, 50)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const d = raw as Record<string, unknown>;
    if (typeof d.id !== 'string' || !/^[\w.:-]{1,128}$/.test(d.id)) continue;
    if (typeof d.kind !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/i.test(d.kind)) continue;
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    // eslint-disable-next-line no-control-regex -- strip non-printable client-reported device metadata
    const cleanText = (x: unknown, max: number) => typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : undefined;
    const name = cleanText(d.name, 96);
    const host = safeReportedHost(d.host);
    const port = Number.isInteger(d.port) && Number(d.port) >= 1 && Number(d.port) <= 65535 ? Number(d.port) : undefined;
    const item: Record<string, unknown> = { id: d.id, kind: d.kind, name: name || d.kind };
    if (host) item.host = host;
    if (port) item.port = port;
    for (const key of ['model', 'uuid', 'mac', 'usn'] as const) {
      const text = cleanText(d[key], 128);
      if (text) item[key] = text;
    }
    for (const key of ['isSlave', 'swept'] as const) if (typeof d[key] === 'boolean') item[key] = d[key];
    out.push(item);
  }
  return out;
}

export const Event = z.object({
  type: z.enum(['play', 'pause', 'toggle', 'seek', 'next', 'previous', 'queue', 'transfer', 'progress', 'stop']),
  ts: z.number(), positionMs: z.number().optional(), trackId: z.string().optional(), queue: z.array(z.string()).max(5000).optional(),
  index: z.number().int().optional(), entryId: z.string().optional(), queueIndex: z.number().int().optional(), to: z.string().optional(), device: z.object({ id: z.string(), name: z.string(), kind: z.string() }).nullable().optional(), playing: z.boolean().optional(),
});
export type SessionEvent = z.infer<typeof Event>;

const clients = new Map<string, Client>();          // clientId -> client
// Sleep timers, one per account: pause at a time (the server fires it, so it
// works whatever is playing and wherever, a locked phone included), or at the
// end of the current track (the player that is playing honours that itself,
// when the track ends).
export type Sleep = { at: number | null; endOfTrack: boolean };
const sleeps = new Map<string, Sleep & { timer?: NodeJS.Timeout }>();
const sessions = new Map<string, Session>();        // uid -> session
const saveTimers = new Map<string, { timer: NodeJS.Timeout; run: () => void }>(); // uid -> a debounced save
const forgotten = new Set<string>(); // accounts deleted while this process runs (sessionForget)

// A frame over the socket's limit closes the socket, and a client re-sends
// its queue on every reconnect: with the limit at 1 MiB, a 2,607-song
// playlist (about 1.1 MB slimmed) was one reconnect every 2 s for 40 minutes
// on a phone (2026-10-13). The limit now has room for the 5,000-entry cap
// below; a queue past QUEUE_MAX_BYTES is dropped, never the socket.
export const WS_MAX_PAYLOAD = 4 * 1024 * 1024;
const QUEUE_MAX_BYTES = 3 * 1024 * 1024;

export const emptySession = (): Session => ({ rev: 0, active: null, trackId: null, queue: [], index: -1, playing: false, positionMs: 0, anchorAt: Date.now(), device: null, lastEventTs: 0, updatedAt: Date.now(), nowPlaying: null, queueItems: [] });

export function positionNow(s: Session, now = Date.now()) { return s.playing ? s.positionMs + (now - s.anchorAt) : s.positionMs; }

// The remembered session is two rows: session:<uid> (the song, where it
// was, the device: rewritten on every save, a few hundred bytes) and
// session:<uid>:queue (up to 5,000 rows: rewritten only when the queue
// changed; the active client reports every 2 s). A row from before the
// split carries its queue itself.
const queueKey = (uid: string) => `session:${uid}:queue`;
const savedQueue = new Map<string, { queue: string[]; items: any[] }>(); // uid -> the arrays last written
function loadSession(db: DB, uid: string): Session {
  const have = sessions.get(uid);
  if (have) return have;
  const row = db.prepare('SELECT v FROM kv WHERE k = ?').get(`session:${uid}`) as any;
  const q = db.prepare('SELECT v FROM kv WHERE k = ?').get(queueKey(uid)) as any;
  const s: Session = row ? { ...emptySession(), ...JSON.parse(row.v), ...(q ? JSON.parse(q.v) : {}), active: null, playing: false } : emptySession();
  sessions.set(uid, s);
  savedQueue.set(uid, { queue: s.queue, items: s.queueItems });
  return s;
}
function writeSession(db: DB, uid: string, s: Session, log: (m: string) => void) {
  const np = s.nowPlaying ? { ...s.nowPlaying, playing: false, position: positionNow(s) / 1000 } : null;
  const set = db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
  const last = savedQueue.get(uid);
  const queueChanged = !last || last.queue !== s.queue || last.items !== s.queueItems;
  try {
    // The queue first: a failed write leaves it marked changed for the next save.
    if (queueChanged) { set.run(queueKey(uid), JSON.stringify({ queue: s.queue.slice(0, 5000), queueItems: s.queueItems.slice(0, 5000) })); savedQueue.set(uid, { queue: s.queue, items: s.queueItems }); }
    set.run(`session:${uid}`, JSON.stringify({ trackId: s.trackId, index: s.index, positionMs: positionNow(s), device: s.device, nowPlaying: np, updatedAt: s.updatedAt }));
  } catch (e: any) { log(`session save: ${e.message}`); }
}
function saveSession(db: DB, uid: string, s: Session, log: (m: string) => void) {
  if (saveTimers.has(uid) || forgotten.has(uid)) return; // a deleted account saves nothing more
  const run = () => { const p = saveTimers.get(uid); if (p) clearTimeout(p.timer); saveTimers.delete(uid); writeSession(db, uid, s, log); };
  saveTimers.set(uid, { timer: setTimeout(run, 1500), run });
}
// Every save still waiting for its debounce, written now (shutdown).
function flushSaves() { for (const p of [...saveTimers.values()]) p.run(); }

export function applyEvent(s: Session, e: SessionEvent, from: string, now: number): { changed: boolean; reason?: string } {
  const pos = () => positionNow(s, now);
  if (e.type === 'progress') {
    // Only the active client's clock counts, and it never rewinds a newer action.
    if (s.active !== from || e.ts < s.lastEventTs) return { changed: false };
    if (typeof e.positionMs === 'number') { s.positionMs = e.positionMs; s.anchorAt = e.ts; }
    if (typeof e.playing === 'boolean') s.playing = e.playing;
    if (e.trackId && e.trackId !== s.trackId) s.trackId = e.trackId;
    if (e.entryId && s.queueItems?.length) { const i = s.queueItems.findIndex((t: any) => t?._entryId === e.entryId); if (i >= 0) s.index = i; }
    else if (Number.isInteger(e.queueIndex) && s.queue[e.queueIndex!] === s.trackId) s.index = e.queueIndex!;
    else if (e.trackId) s.index = s.queue.indexOf(e.trackId);
    return { changed: true };
  }
  if (e.ts < s.lastEventTs) return { changed: false, reason: 'stale' }; // newest wins
  s.lastEventTs = e.ts;
  switch (e.type) {
    case 'queue': {
      s.queue = e.queue ?? s.queue; s.index = Math.min(Math.max(0, e.index ?? 0), Math.max(0, s.queue.length - 1)); s.trackId = s.queue[s.index] ?? null;
      s.positionMs = e.positionMs ?? 0; s.anchorAt = now; s.playing = e.playing ?? true;
      if (!s.active) s.active = from;
      break;
    }
    case 'play': { if (e.trackId) { s.trackId = e.trackId; s.index = s.queue.indexOf(e.trackId); } s.positionMs = e.positionMs ?? (s.trackId ? pos() : 0); s.anchorAt = now; s.playing = true; if (!s.active) s.active = from; break; }
    case 'pause': { s.positionMs = e.positionMs ?? pos(); s.anchorAt = now; s.playing = false; break; }
    case 'toggle': { s.positionMs = pos(); s.anchorAt = now; s.playing = !s.playing; break; }
    case 'stop': { s.positionMs = 0; s.anchorAt = now; s.playing = false; break; }
    case 'seek': { s.positionMs = Math.max(0, e.positionMs ?? 0); s.anchorAt = now; break; }
    case 'next': case 'previous': {
      if (!s.queue.length) break;
      const i = e.type === 'next' ? (s.index + 1) % s.queue.length : (e.positionMs ?? pos()) > 3000 ? s.index : Math.max(0, s.index - 1);
      s.index = i; s.trackId = s.queue[i]; s.positionMs = 0; s.anchorAt = now; s.playing = true; break;
    }
    case 'transfer': {
      if (e.to && clients.has(e.to)) s.active = e.to;
      if (e.device !== undefined) s.device = e.device;
      s.positionMs = e.positionMs ?? pos(); s.anchorAt = now; if (e.playing !== undefined) s.playing = e.playing;
      break;
    }
  }
  return { changed: true };
}

// Which network a client is on: 'lan' for the house, else its public address.
// Speakers found by one client are offered only to clients on the same network.
const ipOf = (req: FastifyRequest) => clientIpOf(req, { trustedProxies: config.trustedProxies, trustedProxyHops: config.trustedProxyHops, trustedProxyHeader: config.trustedProxyHeader });
function networkOf(req: FastifyRequest) {
  const ip = ipOf(req);
  // Keep the existing same-network rule for client-discovered devices. Server
  // devices use the explicit trusted-network policy below.
  const local = ip && (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|fc|fd|::1)/i.test(ip));
  return local ? 'lan' : ip || `unknown:${Math.random().toString(36).slice(2)}`;
}
// A socket that stopped reading must not buffer the whole firehose: past
// ~4 MiB queued it is skipped (the heartbeat will reap it if it is dead).
const wsSend = (ws: WebSocket) => (obj: unknown) => { try { if (ws.readyState === ws.OPEN && ws.bufferedAmount < 4 * 1024 * 1024) ws.send(JSON.stringify(obj)); } catch { /* gone */ } };
const send = (c: Client, obj: unknown) => c.send(obj);
const ofUser = (uid: string) => [...clients.values()].filter((c) => c.uid === uid);

export type SessionOptions = { speakers?: boolean; speakerUrl?: string; bluosGroups?: 'keep' | 'slopify'; webBuild?: string };

const SpeakerJoin = z.object({ leader: z.string().min(1).max(128), members: z.array(z.string().min(1).max(128)).max(32) });
const SpeakerUnjoin = z.object({ speaker: z.string().min(1).max(128) });
const SpeakerVolume = z.object({ level: z.number().min(0).max(100) });
const SpeakerInput = z.object({ input: z.string().min(1).max(128) });
const SpeakerControl = z.object({ action: z.enum(['play', 'pause', 'next', 'previous']) });

export function registerSession(app: FastifyInstance, db: DB, opts: SessionOptions = {}) {
  const log = (m: string) => app.log.error(m);
  const groups = speakerGroups(db);
  // A server speaker in a group carries the group (itself first) for the apps.
  let states: SpeakerStates | null = null;
  const withGroup = (d: any) => {
    const g = groups.groupOf(String(d.id));
    const state = states?.get(String(d.id));
    return { ...d, ...(g.length > 1 ? { group: g } : {}), ...(state ? { state } : {}) };
  };
  const publicIdKey = (() => {
    let k = (db.prepare("SELECT v FROM kv WHERE k='speaker_public_id_key'").get() as any)?.v;
    if (!k) { k = randomBytes(32).toString('hex'); db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO NOTHING').run('speaker_public_id_key', k); k = (db.prepare("SELECT v FROM kv WHERE k='speaker_public_id_key'").get() as any)?.v || k; }
    return String(k);
  })();
  const publicDeviceId = (id: string, admin = false) => admin ? id : `server-device:${createHmac('sha256', publicIdKey).update(id).digest('hex').slice(0, 32)}`;
  const physicalDeviceId = (id: string, admin = false): string | null => {
    if (!discovery || !id) return null;
    if (admin) return discovery.get(id) || id.startsWith('tv:') ? id : null;
    return discovery.list().find((d) => publicDeviceId(d.id) === id)?.id
      || [...discovery.agents.values()].map((a) => `tv:${a.host}`).find((x) => publicDeviceId(x) === id)
      // Older client versions may have cached the previous public physical ID.
      || (discovery.get(id) ? id : id.startsWith('tv:') && discovery.agentAt(id.slice(3)) ? id : null);
  };
  const deviceAllowed = (uid: string, role: string | undefined, ip: string | null, id: string) => {
    if (!discovery) return false;
    const d = discovery.get(id);
    if (!d && !id.startsWith('tv:')) return false;
    if (!canAccessServerDeviceAt(db, ip, { role }, id)) return false;
    // A synchronized BluOS group is one control target: never let one visible
    // member indirectly start or control members hidden by another policy.
    const members = groups.groupOf(id);
    return members.every((member) => canAccessServerDeviceAt(db, ip, { role }, member));
  };
  const offsetsFor = (self: Client) => Object.fromEntries((db.prepare("SELECT k, v FROM kv WHERE k LIKE 'offset:%'").all() as any[]).flatMap((r) => {
    const id = String(r.k).slice(7);
    if (discovery?.get(id)) return deviceAllowed(self.uid, self.role, self.ip || null, id) ? [[publicDeviceId(id, self.role === 'admin'), Number(r.v)]] : [];
    return [[id, Number(r.v)]]; // client-discovered offsets retain their existing contract
  }));
  const denyDevice = (self: Client, id?: string) => {
    const now = Date.now();
    if (now - (self._lastDeviceDenied || 0) > 60000) {
      self._lastDeviceDenied = now;
      if (self.auditReq) auditEvent(db, self.auditReq, 'device.access.denied', self.uid, self.name, id ? 'server-device' : null, {});
    }
    send(self, { type: 'device-error' }); // no names, ids or existence hints
  };
  const publicDevice = (d: any, self: Client) => {
    const admin = self.role === 'admin';
    const item = withGroup(d);
    if (admin) return item;
    const { host: _host, port: _port, avTransport: _av, renderingControl: _rc, connectionManager: _cm, raop: _raop, airplay: _airplay, ...safe } = item;
    void _host; void _port; void _av; void _rc; void _cm; void _raop; void _airplay;
    return { ...safe, id: publicDeviceId(String(d.id)), ...(safe.group ? { group: (safe.group as string[]).map((id) => publicDeviceId(id)) } : {}) };
  };
  const rosterFor = (self: Client, s: Session) => {
    const players: any[] = [], lanDevices: any[] = [];
    // A speaker the server sees itself is the server's to drive. A desktop that
    // connected first used to win the phone's list, and the phone's "Node" then
    // ran through that desktop's window (11-04: its poll and stall restart
    // fought the pause buttons, and it stopped when the desktop did).
    const servedList = discovery ? discovery.list().filter((d) => deviceAllowed(self.uid, self.role, self.ip || null, d.id)) : [];
    const served = new Set(servedList.map((d) => String(d.id)));
    // The same box by where it answers: the desktop's own Cast ids differ from
    // the server's (mDNS fqdn, or its address), and its copy was listed again.
    const at = (d: any) => (d?.host ? `${d.kind}@${d.host}:${d.port ?? ''}` : '');
    const servedAt = new Set(servedList.map(at).filter(Boolean));
    for (const c of ofUser(self.uid)) {
      if (c.id !== self.id && (c.kind !== 'server' || servedList.length)) {
        const np = c.kind === 'server' && c.player?.device && !deviceAllowed(self.uid, self.role, self.ip || null, c.player.device.id)
          ? { ...(c.nowPlaying || {}), device: { id: 'unavailable', kind: 'unavailable', name: 'Device unavailable' } }
          : c.nowPlaying || null;
        players.push({ id: c.id, name: c.name, kind: c.kind, form: c.form ?? null, canPlay: c.canPlay, nowPlaying: np, sameNetwork: c.kind === 'server' || c.net === self.net });
      }
      // The server's speakers are for everyone; a client's own only for clients on its network.
      // A Cast TV whose Slopify TV app is connected right now is listed once, as that app.
      if (c.kind === 'server' || c.net === self.net) for (const d of c.devices || []) {
        // The server client carries the unfiltered discovery snapshot; never
        // emit it directly because denied devices must be absent, including
        // their names, ids and counts, from every recipient's roster.
        if (c.kind === 'server' && !served.has(String(d.id))) continue;
        if (c.kind === 'server' && d.kind === 'cast' && appOnTv(self.uid, d.host)) continue;
        // A client's own copy of such a TV (the desktop finds Cast devices itself) would be
        // played by that client as plain Cast: the server's copy is the one offered.
        if (c.kind !== 'server' && d.kind === 'cast' && discovery && isAgentTv(d)) continue;
        // A desktop from before 0.1.148 on Linux also listed each BluOS player by its
        // mDNS name ("bluos:NODE2i-98C1.local") next to its address: one player, twice.
        if (c.kind !== 'server' && d.kind === 'bluos' && !/^bluos:\d+\.\d+\.\d+\.\d+$/.test(String(d.id))) continue;
        if (c.kind !== 'server' && (served.has(String(d.id)) || servedAt.has(at(d)))) continue;
        lanDevices.push({ ...(c.kind === 'server' ? publicDevice(d, self) : d), viaClient: c.id });
      }
    }
    // An agent TV the server cannot see as a Cast device (some TVs keep the
    // Cast setup port closed) is still offered, as the app it can open.
    if (discovery) for (const a of discovery.agents.values()) {
      if (!a.app || appOnTv(self.uid, a.host) || !deviceAllowed(self.uid, self.role, self.ip || null, `tv:${a.host}`)) continue;
      if (discovery.list().some((d) => d.kind === 'cast' && d.host === a.host)) continue;
      const d = { id: `tv:${a.host}`, kind: 'tv', name: a.name, model: 'Slopify TV', host: a.host, port: a.port };
      lanDevices.push({ ...publicDevice(d, self), viaClient: `server:${self.uid}` });
    }
    const activeHidden = s.active === `server:${self.uid}` && !servedList.some((d) => d.id === s.device?.id);
    return { type: 'roster', players, lanDevices, activeClientId: activeHidden ? null : s.active };
  };
  const broadcastRoster = (uid: string) => { const s = loadSession(db, uid); for (const c of ofUser(uid)) send(c, rosterFor(c, s)); };
  // A Cast device that is one of the agent TVs, however a client identifies it
  // (the desktop's own ids differ from the server's): by id, address or name.
  const isAgentTv = (d: any) => {
    if (!discovery) return false;
    const sd = discovery.get(String(d.id));
    if (sd && discovery.agentAt(sd.host)) return true;
    if (d.host && discovery.agentAt(String(d.host))) return true;
    return [...discovery.agents.values()].some((a) => a.name === d.name);
  };
  // The account's Slopify TV app connected from that TV's address (its home screen agent says it is a TV).
  const appOnTv = (uid: string, host: string | undefined): Client | null => {
    if (!host || !discovery?.agentAt(host)) return null;
    return ofUser(uid).find((c) => c.kind !== 'server' && c.canPlay && c.ip === host && c.open?.() !== false) ?? null;
  };
  // Picking a Cast TV that runs the Slopify TV app: open the app (through the
  // home screen's agent), wait for it to connect, and hand the session to it as
  // a normal player, so the TV shows the lyrics and visualizer instead of the
  // bare Cast receiver. Any failure (no agent, not signed in there, slow) falls
  // back to casting as before.
  const transferViaTv = async (me: Client, server: Client, cmd: any) => {
    const id = String(cmd.deviceId || '');
    const dev = discovery?.get(id);
    const agent = dev && dev.kind === 'cast' ? discovery?.agentAt(dev.host) : id.startsWith('tv:') ? discovery?.agentAt(id.slice(3)) : null;
    const forward = (target: Client, c: any) => send(target, { type: 'command', from: me.id, command: c });
    if (!agent) { forward(server, cmd); return; }
    const host = agent.host, tvName = dev?.name || agent.name;
    let tv = appOnTv(me.uid, host);
    if (!tv) {
      app.log.info(`session: ${me.name} -> ${tvName}: opening the Slopify TV app via ${agent.host}`);
      try {
        const res = await fetch(`http://${agent.host}:${agent.port}/open`, { method: 'POST', signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw new Error(`agent ${res.status}`);
        const until = Date.now() + 20000;
        while (!tv && Date.now() < until) { await new Promise((r) => setTimeout(r, 500)); tv = appOnTv(me.uid, host); }
        if (tv) await new Promise((r) => setTimeout(r, 1200)); // the page is up; let its player settle
      } catch (e: any) { app.log.info(`session: tv agent ${agent.host}: ${e?.message || e}`); }
    }
    if (tv) { app.log.info(`session: ${me.name} -> ${tv.name} (TV app) : transfer`); forward(tv, { ...cmd, deviceId: 'local' }); broadcastRoster(me.uid); }
    else if (dev) { app.log.info(`session: ${tvName}: TV app did not connect, casting`); forward(server, cmd); }
    else app.log.info(`session: ${tvName}: TV app did not connect and the TV is not a Cast target here; nothing played`);
  };
  // The remembered session, with the position as it is now.
  const sessionMsg = (s: Session, recipient?: Client) => {
    if (!s.nowPlaying) return null;
    const nowPlaying = { ...s.nowPlaying, playing: s.playing, position: positionNow(s) / 1000 };
    if (recipient && s.active === `server:${recipient.uid}` && s.device?.id && !deviceAllowed(recipient.uid, recipient.role, recipient.ip || null, s.device.id)) {
      nowPlaying.device = { id: 'unavailable', kind: 'unavailable', name: 'Device unavailable' };
    }
    return { type: 'session', nowPlaying, queue: s.queueItems || [], at: s.updatedAt };
  };
  // The same song logged within a minute is the same listen reported twice
  // (a second device, a reconnect mid-song), unless that log is from before
  // this listen began (listenStart: when it was at 0, from the reported
  // position; a short song on repeat-one is a new play every time round).
  const logPlay = (uid: string, trackId: string, client: string, listenStart = -Infinity, ctx: unknown = null, picked = false) => {
    const last = db.prepare('SELECT track_id, at FROM plays WHERE user_id = ? ORDER BY at DESC LIMIT 1').get(uid) as any;
    if (!(last && last.track_id === trackId && Date.now() - last.at < 60000 && last.at >= listenStart - 2000)) { db.prepare('INSERT OR IGNORE INTO plays (user_id, track_id, at, client, src) VALUES (?, ?, ?, ?, ?)').run(uid, trackId, Date.now(), client, playSrc(db, uid, trackId, ctx, picked)); (app as any).scrobbleStart?.(uid, trackId, Date.now()); }
  };
  // How each song went (skips, play length): for the brain's learning.
  const insEvent = db.prepare('INSERT INTO play_events (user_id, track_id, at, ms_played, end_ms, duration_ms, reason, shuffle, client, client_event_id) VALUES (@user_id, @track_id, @at, @ms_played, @end_ms, @duration_ms, @reason, @shuffle, @client, @client_event_id)');
  const durOf = db.prepare('SELECT duration_ms FROM tracks WHERE id = ?');
  const plays = playTracker((e) => { if (forgotten.has(e.user_id)) return; try { insEvent.run(e); } catch (err: any) { app.log.warn(`play event: ${err.message}`); } });
  const durationOf = (id: string) => (durOf.get(id) as any)?.duration_ms ?? null;
  app.decorate('sessionOf', (uid: string) => loadSession(db, uid));
  // Anyone playing anything, any account: apps and browsers by their reports,
  // speakers by the server's own players (the brain can pause for it).
  app.decorate('listeningNow', () => plays.live() + [...clients.values()].filter((c) => c.kind === 'server' && c.player?.playing).length);
  // Likes changed over HTTP reach the open clients too.
  // A token that was logged out, removed or outlived by a password change:
  // the socket it signed in on is closed, so the account's session is not
  // driven by a credential that no longer exists.
  app.decorate('sessionRevoke', (token: string) => {
    for (const c of [...clients.values()]) if (c.token === token) { try { c.kick?.(4003, 'signed out'); } catch { /* gone */ } }
  });
  // An account deleted (auth.ts): its sockets closed, its speakers stopped
  // and its "Home speakers" client gone, its sleep timer and pending save
  // dropped, and nothing saved or logged for it after (a socket's close
  // comes later and would write its session and play events back).
  app.decorate('sessionForget', (uid: string) => {
    forgotten.add(uid);
    for (const c of ofUser(uid)) {
      clients.delete(c.id); plays.close(c.id);
      if (c.player) void c.player.stopAll().catch(() => {});
      try { c.kick?.(4003, 'account deleted'); } catch { /* gone */ }
    }
    const z = sleeps.get(uid); if (z?.timer) clearTimeout(z.timer); sleeps.delete(uid);
    const p = saveTimers.get(uid); if (p) clearTimeout(p.timer); saveTimers.delete(uid);
    sessions.delete(uid); savedQueue.delete(uid);
  });
  app.decorate('sessionLike', (uid: string, itemId: string, liked: boolean, at: number) => { for (const c of ofUser(uid)) send(c, { type: 'like', itemId, liked, at }); });
  // Your Library's folders or order changed (libraryLayout.ts): the account's clients read it again.
  app.decorate('sessionLibraryLayout', (uid: string, rev: string) => { for (const c of ofUser(uid)) send(c, { type: 'prefs', prefs: { _libraryLayout: rev } }); });

  // --- the server's own speakers -----------------------------------------------
  // One virtual client per account ("Home speakers") carries the speakers the
  // server found and, once a session is put on one, plays it (ServerPlayer).
  const discovery = opts.speakers ? new Discovery((list) => {
    for (const c of clients.values()) if (c.kind === 'server') c.devices = list;
    for (const uid of new Set([...clients.values()].map((c) => c.uid))) broadcastRoster(uid);
    const ids = new Set(list.map((d) => d.id));
    for (const c of clients.values()) c.player?.speakersChanged(ids);
  }, (m) => app.log.warn(m)) : null;
  // AirPlay: the cliairplay program, this server's DACP id (pairings are
  // signed with it, so it is kept), and the pairing credentials per speaker.
  const kvGet = (k: string) => (db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null;
  const kvSet = (k: string, v: string) => db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  if (discovery) {
    airplayConfig.binary = findBinary();
    let dacp = kvGet('airplay_dacp');
    if (!dacp) { dacp = randomBytes(8).toString('hex').toUpperCase(); kvSet('airplay_dacp', dacp); }
    airplayConfig.dacp = dacp;
    airplayConfig.credentials = (id) => kvGet(`airplay_credentials:${id}`);
    airplayConfig.password = (id) => kvGet(`airplay_password:${id}`);
    airplayConfig.log = (m) => app.log.info(m);
    airplayConfig.iface = lanAddress();
    if (!airplayConfig.binary) app.log.warn('AirPlay speakers are off: the cliairplay program was not found (it ships in the Docker image; set CLIAIRPLAY to its path otherwise)');
  }
  if (discovery) { discovery.start(); app.addHook('onClose', async () => { discovery.stop(); states?.stop(); for (const c of clients.values()) await c.player?.shutdown(); }); }
  const speakerToken = (uid: string) => {
    const row = db.prepare("SELECT token FROM tokens WHERE user_id = ? AND kind = 'speaker' LIMIT 1").get(uid) as any;
    if (row) return row.token as string;
    const t = newToken();
    db.prepare('INSERT INTO tokens (token, user_id, device, kind, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)').run(t, uid, 'Home speakers', 'speaker', Date.now(), Date.now());
    return t;
  };
  const serverClientFor = (uid: string): Client | null => {
    if (!discovery) return null;
    const id = `server:${uid}`;
    const have = clients.get(id); if (have) return have;
    const c: Client = { id, uid, name: 'Home speakers', kind: 'server', canPlay: false, net: 'lan', lastSeen: Date.now(), devices: discovery.list(), nowPlaying: null, queue: null, close: () => {}, send: () => {} };
    c.send = (obj: any) => { if (obj?.type === 'command') void c.player?.execute(obj.command); };
    c.player = new ServerPlayer(uid, {
      db, discovery, speakerUrl: opts.speakerUrl || '', token: () => speakerToken(uid), log: (m) => app.log.info(m),
      report: (np) => handle(c, { type: 'nowplaying', nowPlaying: np }),
      groupOf: (id) => groups.groupOf(id),
      scrobble: (trackId, at) => (app as any).scrobbleStart?.(uid, trackId, at),
      reportQueue: (rows) => handle(c, { type: 'queue', queue: rows }),
      claim: () => handle(c, { type: 'claim' }),
      sleepAtTrackEnd: () => !!sleeps.get(uid)?.endOfTrack,
      sleepDone: () => setSleep(uid, null, 'end of track'),
    });
    clients.set(id, c);
    return c;
  };
  // --- each speaker on its own (volume, inputs, its own playback) ------------------
  if (discovery) {
    states = new SpeakerStates(discovery, () => { for (const uid of new Set([...clients.values()].map((c) => c.uid))) broadcastRoster(uid); });
    states.start();
  }
  const speakerCall = async (reply: any, run: () => Promise<void>) => {
    if (!states) return reply.code(404).send({ error: 'speakers are off on this server' });
    try { await run(); return { ok: true }; } catch (e: any) { return reply.code(e.status || 502).send({ error: e.message }); }
  };
  const sid = (req: any) => String((req.params as any).id || '');
  const denied = new Map<string, number>();
  const deniedReply = (req: any, reply: any, target = 'server-device') => {
    const user = req.user, ip = ipOf(req), now = Date.now(), key = `${user?.id || 'unknown'}:${ip || 'unknown'}`;
    if (now - (denied.get(key) || 0) > 60000) {
      denied.set(key, now);
      try { auditEvent(db, req, 'device.access.denied', user?.id || null, user?.name || null, target, {}); } catch { /* audit failure must not change the generic denial */ }
    }
    return reply.code(404).send({ error: 'not found' });
  };
  const visibleId = (id: string, user: any, ip: string | null) => {
    const physical = physicalDeviceId(id, user?.role === 'admin');
    return physical && deviceAllowed(user?.id || '', user?.role, ip, physical) ? physical : null;
  };
  app.post('/api/speakers/:id/volume', { preHandler: (app as any).requireUser }, async (req, reply) => {
    const b = SpeakerVolume.safeParse(req.body); if (!b.success) return reply.code(400).send({ error: 'level 0-100 required' });
    const id = visibleId(sid(req), req.user, ipOf(req)); if (!id) return deniedReply(req, reply);
    return speakerCall(reply, () => states!.setVolume(id, b.data.level));
  });
  app.post('/api/speakers/:id/input', { preHandler: (app as any).requireUser }, async (req, reply) => {
    const b = SpeakerInput.safeParse(req.body); if (!b.success) return reply.code(400).send({ error: 'input required' });
    const id = visibleId(sid(req), req.user, ipOf(req)); if (!id) return deniedReply(req, reply);
    return speakerCall(reply, () => states!.playInput(id, b.data.input));
  });
  app.post('/api/speakers/:id/control', { preHandler: (app as any).requireUser }, async (req, reply) => {
    const b = SpeakerControl.safeParse(req.body); if (!b.success) return reply.code(400).send({ error: 'action must be play, pause, next or previous' });
    const id = visibleId(sid(req), req.user, ipOf(req)); if (!id) return deniedReply(req, reply);
    return speakerCall(reply, () => states!.control(id, b.data.action));
  });

  // Admin-only policy/configuration is intentionally available from any
  // network. Playback listings and controls remain independently gated.
  app.get('/api/admin/device-access', { preHandler: (app as any).requireAdmin }, async (req: any) => {
    const settings = getDeviceAccessSettings(db), ip = ipOf(req);
    return { ...settings, envManaged: config.trustedNetworksEnv, currentIp: ip, currentIpTrusted: clientIsTrustedNetwork(ip, settings), notice: !settings.noticeDismissed,
      devices: (discovery?.list() || []).map((d) => ({ id: d.id, kind: d.kind, name: d.name, model: d.model, host: d.host, port: d.port, online: true, policy: settings.perDevice[d.id] || settings.defaultPolicy,
        group: groups.groupOf(d.id).length > 1 ? groups.groupOf(d.id) : undefined })) };
  });
  app.put('/api/admin/device-access', { preHandler: (app as any).requireAdmin }, async (req: any, reply) => {
    const current = getDeviceAccessSettings(db);
    try {
      const next = validateDeviceAccessUpdate(req.body, current, config.trustedNetworksEnv);
      saveDeviceAccessSettings(db, next);
      auditEvent(db, req, 'device.access.policy_changed', req.user.id, req.user.name, null, { defaultPolicy: next.defaultPolicy, adminOverride: next.adminOverride, networkCount: next.trustedNetworks.length, deviceOverrideCount: Object.keys(next.perDevice).length });
      for (const uid of new Set([...clients.values()].map((c) => c.uid))) broadcastRoster(uid);
      return { ...next, envManaged: config.trustedNetworksEnv, currentIp: ipOf(req), currentIpTrusted: clientIsTrustedNetwork(ipOf(req), next), notice: !next.noticeDismissed,
        devices: (discovery?.list() || []).map((d) => ({ id: d.id, kind: d.kind, name: d.name, model: d.model, host: d.host, port: d.port, online: true, policy: next.perDevice[d.id] || next.defaultPolicy })) };
    } catch (e: any) { return reply.code(400).send({ error: e.message }); }
  });
  app.get('/api/admin/connection-check', { preHandler: (app as any).requireAdmin }, async (req: any) => {
    const peer = normalizeIp(req.socket?.remoteAddress), resolved = ipOf(req), settings = getDeviceAccessSettings(db);
    const warnings: { code: string; message: string }[] = [];
    const peerPrivate = !!peer && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|fc|fd|::1)/i.test(peer);
    if (peerPrivate && !config.trustedProxies.length) warnings.push({ code: 'proxy-not-trusted', message: 'The server sees a private or Docker address and TRUSTED_PROXIES is empty. Forwarded client IPs are ignored, so remote requests may be mistaken for this proxy.' });
    if (peer && resolved === peer && config.trustedProxies.length) warnings.push({ code: 'proxy-address', message: 'The resolved client IP equals the proxy connection address. Check NPM forwarding and TRUSTED_PROXY_HEADER; requests may all appear to come from the proxy.' });
    if (resolved && resolved === peer && clientIsTrustedNetwork(resolved, settings)) warnings.push({ code: 'all-local', message: 'This request resolves to a trusted proxy address inside TRUSTED_NETWORKS. If other requests resolve the same way, remote users may appear local.' });
    if (!settings.trustedNetworks.length) warnings.push({ code: 'no-networks', message: 'TRUSTED_NETWORKS is empty. No ordinary client is considered local; trusted-only devices are available only to admins while the admin override is on.' });
    return { peer, headers: { 'x-forwarded-for': req.headers['x-forwarded-for'] || null, 'x-real-ip': req.headers['x-real-ip'] || null, 'cf-connecting-ip': req.headers['cf-connecting-ip'] || null }, resolvedClientIp: resolved, trustedNetwork: clientIsTrustedNetwork(resolved, settings), warnings };
  });

  // --- AirPlay pairing (Apple TV and other devices that ask for a PIN) -------------
  // POST without a pin: the speaker shows a PIN. POST again with it: the
  // credentials are kept and used from the next connection on. POST with
  // { password } instead: the speaker's AirPlay password.
  const pairings = new Map<string, AirPlayPairing>();
  app.post('/api/admin/speakers/:id/pair', { preHandler: (app as any).requireAdmin }, async (req, reply) => {
    const d = discovery?.get(sid(req));
    if (!d || d.kind !== 'airplay') return reply.code(404).send({ error: 'no such AirPlay speaker' });
    const pin = String((req.body as any)?.pin ?? '').replace(/\D/g, '');
    // A speaker with a password (AirPlay settings on the device): kept, and
    // sent from the next connection on. An empty one clears it.
    const password = (req.body as any)?.password;
    if (typeof password === 'string') {
      if (password) kvSet(`airplay_password:${d.id}`, password.slice(0, 128)); else db.prepare('DELETE FROM kv WHERE k = ?').run(`airplay_password:${d.id}`);
      return { ok: true };
    }
    try {
      if (!pin) {
        pairings.get(d.id)?.cancel();
        const p = new AirPlayPairing(d);
        pairings.set(d.id, p);
        await p.start();
        return { ok: true, waitingForPin: true };
      }
      const p = pairings.get(d.id);
      if (!p) return reply.code(409).send({ error: 'start pairing first' });
      pairings.delete(d.id);
      kvSet(`airplay_credentials:${d.id}`, await p.finish(pin));
      return { ok: true, paired: true };
    } catch (e: any) { pairings.delete(d.id); return reply.code(502).send({ error: e.message }); }
  });

  // --- speaker groups ------------------------------------------------------------
  // Speakers just added on purpose (a join): they may be taken from other music.
  let joining = new Set<string>();
  groups.onChange(() => {
    for (const uid of new Set([...clients.values()].map((c) => c.uid))) broadcastRoster(uid);
    for (const c of clients.values()) void c.player?.regroup(joining);
  });
  const auth = { preHandler: (app as any).requireUser };
  const groupsFor = (req: any) => groups.list().filter((g) => g.every((id) => deviceAllowed(req.user.id, req.user.role, ipOf(req), id)))
    .map((g) => g.map((id) => publicDeviceId(id, req.user.role === 'admin')));
  app.get('/api/speakers/groups', auth, async (req: any) => ({ groups: groupsFor(req) }));
  app.post('/api/speakers/groups', auth, async (req, reply) => {
    const b = SpeakerJoin.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'leader and members required' });
    const requested = [b.data.leader, ...b.data.members];
    const ids = requested.map((id) => visibleId(id, req.user, ipOf(req)));
    if (ids.some((id) => !id)) return deniedReply(req, reply);
    const physical = ids as string[];
    for (const id of physical) {
      const d = discovery?.get(id);
      if (!d) return deniedReply(req, reply);
      if (d.kind !== 'bluos') return reply.code(400).send({ error: `${d.name} cannot be grouped: only BluOS speakers play in sync (group Chromecasts in Google Home)` });
    }
    // Every speaker named in a join is wanted, the one it started from too:
    // Home Assistant's group dialog joins the others to the speaker it is
    // open on, and that one was still skipped as busy.
    joining = new Set(physical);
    try { groups.join(physical[0], physical.slice(1)); } finally { joining = new Set(); }
    return { groups: groupsFor(req) };
  });
  app.post('/api/speakers/groups/clear', auth, async (req: any, reply) => {
    if (groups.list().flat().some((id) => !visibleId(id, req.user, ipOf(req)))) return deniedReply(req, reply);
    groups.clear(); return { groups: [] };
  });
  app.post('/api/speakers/groups/unjoin', auth, async (req, reply) => {
    const b = SpeakerUnjoin.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'speaker required' });
    const id = visibleId(b.data.speaker, req.user, ipOf(req));
    if (!id) return deniedReply(req, reply);
    groups.unjoin(id);
    return { groups: groupsFor(req) };
  });

  // Groups not made by Slopify are unlinked (BLUOS_GROUPS=slopify).
  if (discovery && opts.bluosGroups === 'slopify') {
    const sweep = async () => {
      const byHost = new Map(discovery.list().filter((d) => d.kind === 'bluos').map((d) => [d.host, d]));
      for (const d of byHost.values()) {
        try {
          const st = await new BluOSTransport(d).sync();
          const ours = new Set(linkedGroups.get(d.id) || []);
          for (const sl of st.slaves) {
            if (ours.has(byHost.get(sl.host)?.id || '')) continue;
            await new BluOSTransport(d).removeSlave(sl.host, sl.port);
            app.log.info(`speaker groups: unlinked ${byHost.get(sl.host)?.name || sl.host} from ${d.name} (not a Slopify group)`);
          }
        } catch { /* unreachable now; next sweep */ }
      }
    };
    const timer = setInterval(() => void sweep(), 60000); timer.unref();
    setTimeout(() => void sweep(), 5000).unref();
    app.addHook('onClose', async () => clearInterval(timer));
  }

  app.decorate('speakers', { list: () => (discovery ? discovery.list().map((d) => ({ ...d, playing: [...clients.values()].some((c) => c.kind === 'server' && c.player?.device?.id === d.id && c.player.playing) })) : []) });

  // The next five tracks of whatever is playing get transcoded ahead of time
  // (low priority, the start rung first), so skipping around the queue lands
  // on finished playlists.
  const phoneQuality = db.prepare(`SELECT json_extract(json, '$.phoneQuality') AS quality
    FROM prefs WHERE user_id = ? AND json_valid(json)`);
  const warmAhead = (client: Client, ids: string[], index: number) => {
    if (index < 0 || !(app as any).warmTracks) return;
    // The hybrid player warms only tracks that need encoding, with the
    // correct policy for its codec support. An unfiltered warm defeats that.
    if ((client.form === 'phone' || client.kind === 'phone')
      && (phoneQuality.get(client.uid) as any)?.quality === 'lossless-320') return;
    (app as any).warmTracks(client.uid, ids.slice(index + 1, index + 6));
  };

  // --- sleep timer --------------------------------------------------------------------
  const sleepOut = (uid: string): Sleep | null => { const z = sleeps.get(uid); return z ? { at: z.at, endOfTrack: z.endOfTrack } : null; };
  function setSleep(uid: string, next: Sleep | null, why: string) {
    const old = sleeps.get(uid);
    if (old?.timer) clearTimeout(old.timer);
    sleeps.delete(uid);
    if (next) {
      const z: Sleep & { timer?: NodeJS.Timeout } = { ...next };
      if (next.at) {
        z.timer = setTimeout(() => {
          if (sleeps.get(uid) !== z) return;
          const s = loadSession(db, uid);
          const target = s.active ? clients.get(String(s.active)) : null;
          app.log.info(`session: sleep timer: ${target ? `pausing ${target.name}` : 'nothing playing'}`);
          if (target && s.playing) send(target, { type: 'command', from: 'server', command: { action: 'setPlaying', playing: false } });
          setSleep(uid, null, 'timer');
        }, Math.max(0, next.at - Date.now()));
        z.timer.unref?.();
      }
      sleeps.set(uid, z);
    }
    if (next || old) app.log.info(`session: sleep timer ${next ? (next.endOfTrack ? 'at the end of this track' : `at ${new Date(next.at!).toISOString()}`) : `cleared (${why})`}`);
    for (const c of ofUser(uid)) send(c, { type: 'sleep', sleep: sleepOut(uid) });
  }
  app.decorate('sleepOf', sleepOut);

  // --- one message from a client (or from the server player) ---------------------
  const handle = (me: Client, msg: any) => {
    me.lastSeen = Date.now();
    const s = loadSession(db, me.uid);
    const now = Date.now();
    switch (msg.type) {
      // The client's send time comes back with ours: it measures the round trip and
      // keeps a clock offset, so every mirror extrapolates the playhead on the SAME
      // clock (the one the server stamped the report with), not its own receipt time.
      case 'ping': send(me, { type: 'pong', now, t: typeof msg.t === 'number' ? msg.t : undefined }); break;
      case 'devices': {
        // Discovery reports can contain up to 50 entries; cap their update rate
        // so a buggy or hostile client cannot force roster broadcasts in a loop.
        if (now - (me._lastDevicesAt ?? 0) < 250) break;
        me._lastDevicesAt = now;
        me.devices = sanitizeReportedDevices(msg.devices);
        broadcastRoster(me.uid);
        break;
      }
      case 'queue': {
        me.queue = Array.isArray(msg.queue) ? msg.queue.slice(0, 5000) : null;
        if (me.queue && JSON.stringify(me.queue).length > QUEUE_MAX_BYTES) { app.log.warn(`oversize queue from ${me.name} dropped`); me.queue = null; break; }
        if (me.queue && (!s.active || s.active === me.id)) {
          const ids = me.queue.map((t: any) => t?.Id).filter((x: any) => typeof x === 'string');
          const entryAt = typeof me.nowPlaying?.entryId === 'string' ? me.queue.findIndex((t: any) => t?._entryId === me.nowPlaying.entryId) : -1;
          const reportedAt = Number.isInteger(me.nowPlaying?.queueIndex) && ids[me.nowPlaying.queueIndex] === me.nowPlaying?.itemId ? me.nowPlaying.queueIndex : -1;
          const idx = entryAt >= 0 ? entryAt : reportedAt >= 0 ? reportedAt : (s.trackId ? ids.indexOf(s.trackId) : -1);
          s.queue = ids; s.queueItems = me.queue; s.index = idx; s.rev++; s.updatedAt = now; saveSession(db, me.uid, s, log);
          warmAhead(me, ids, idx);
        }
        for (const c of ofUser(me.uid)) if (c.id !== me.id) send(c, { type: 'queue', from: me.id, queue: me.queue });
        break;
      }
      case 'nowplaying': {
        const np = msg.nowPlaying && typeof msg.nowPlaying === 'object' ? msg.nowPlaying : null;
        // Stamped with the server clock at receipt: mirrors measure elapsed time from
        // this (with their pong-derived offset), so they all agree with each other.
        me.nowPlaying = np ? { ...np, serverAt: now } : null;
        if (me.kind !== 'homeassistant') plays.report(me.id, me.uid, me.name, np, durationOf);
        // A play is logged once the same track has been reported playing for
        // 8 s: songs skipped past while hunting for one never enter history.
        // Once per listen: another song, nothing playing, or this one again
        // from the top (repeat-one, a replay) starts a new listen.
        if (me.kind !== 'server') {
          const id = np && typeof np.itemId === 'string' ? np.itemId : null;
          const posMs = Math.max(0, Number(np?.position) || 0) * 1000;
          if (!id) me._listen = undefined;
          else {
            if (!me._listen || me._listen.id !== id || isReplay(me._listen.pos, posMs)) me._listen = { id, pos: posMs, since: null, logged: false };
            const l = me._listen;
            l.pos = posMs;
            if (np.playing) {
              if (l.since == null) l.since = now;
              else if (now - l.since >= 8000 && !l.logged) { l.logged = true; logPlay(me.uid, id, me.name, np.position != null && Number.isFinite(Number(np.position)) ? now - posMs : -Infinity, np.ctx, np.picked === true); }
            }
          }
        }
        // Sound coming out of a client nobody else has claimed makes it the active one.
        if (np?.playing && !s.active) { s.active = me.id; s.claimedAt = now; s.rev++; }
        // The active client has nothing playing any more: release the session,
        // frozen where it was, so the others keep it (the server's speaker
        // client never disconnects, so this is how it lets go).
        if (!np && s.active === me.id) {
          s.positionMs = positionNow(s); s.anchorAt = now; s.playing = false; s.active = null; s.rev++; s.updatedAt = now; saveSession(db, me.uid, s, log);
          for (const c of ofUser(me.uid)) if (c.id !== me.id) { const sm = sessionMsg(s, c); if (sm) send(c, sm); }
        }
        if (np && s.active === me.id) {
          applyEvent(s, { type: 'progress', ts: now, positionMs: Math.max(0, Math.round((Number(np.position) || 0) * 1000)), playing: !!np.playing, trackId: typeof np.itemId === 'string' ? np.itemId : undefined, entryId: typeof np.entryId === 'string' ? np.entryId : undefined, queueIndex: Number.isInteger(np.queueIndex) ? np.queueIndex : undefined }, me.id, now);
          s.nowPlaying = np; s.device = np.device && typeof np.device === 'object' ? { id: String(np.device.id ?? ''), name: String(np.device.name ?? ''), kind: String(np.device.kind ?? '') } : s.device;
          if (me.queue) { if (s.queueItems !== me.queue) { s.queueItems = me.queue; s.queue = me.queue.map((t: any) => t?.Id).filter((x: any) => typeof x === 'string'); } const at = typeof np.entryId === 'string' ? me.queue.findIndex((t: any) => t?._entryId === np.entryId) : -1; const ri = Number.isInteger(np.queueIndex) && s.queue[np.queueIndex] === np.itemId ? np.queueIndex : -1; s.index = at >= 0 ? at : ri >= 0 ? ri : (s.trackId ? s.queue.indexOf(s.trackId) : -1); }
          s.updatedAt = now; saveSession(db, me.uid, s, log);
          if (np.itemId !== me._lastWarmFor) { me._lastWarmFor = np.itemId; warmAhead(me, s.queue, s.index); }
        }
        broadcastRoster(me.uid);
        break;
      }
      case 'claim': {
        // The latest press of play on the account is the one making sound.
        // A fresh claim is a press now. A reconnecting client re-asserting
        // the claim it held before the drop (a locked phone, a play pressed
        // with no connection, a server restart) says how long ago it pressed:
        // if another connected device pressed play since, that one keeps the
        // session and the comer yields; pressed later than that device, the
        // comer takes over and that device is told to stop.
        const at = msg.reassert ? now - Math.min(Math.max(0, Number(msg.ago) || 0), 7 * 86400000) : now;
        const holder = s.active && s.active !== me.id ? clients.get(String(s.active)) : undefined;
        if (msg.reassert && holder && (s.claimedAt ?? 0) > at) {
          app.log.info(`session: ${me.name} came back; ${holder.name} pressed play since, so ${me.name} yields`);
          send(me, { type: 'command', from: String(s.active), command: { action: 'yield' } });
          broadcastRoster(me.uid);
          break;
        }
        // "Play here": this client becomes the one making sound; the others yield.
        if (s.active !== me.id) { app.log.info(`session: ${me.name} ${msg.reassert ? `came back with a newer press and ` : ''}claims playback from ${holder?.name || s.active || 'nobody'}`); s.lastEventTs = now; s.active = me.id; s.rev++; s.updatedAt = now; }
        s.claimedAt = at;
        for (const c of ofUser(me.uid)) if (c.id !== me.id) send(c, { type: 'command', from: me.id, command: { action: 'yield' } });
        broadcastRoster(me.uid);
        break;
      }
      case 'command': {
        const target = clients.get(String(msg.to));
        const requestId = typeof msg.requestId === 'string' && /^[\w-]{1,64}$/.test(msg.requestId) ? msg.requestId : null;
        const acknowledge = (status: 'accepted' | 'unavailable' | 'denied') => {
          if (requestId) send(me, { type: 'command-ack', requestId, status });
        };
        if (target && target.uid === me.uid) {
          const a = typeof msg.command?.action === 'string' ? msg.command.action : '?';
          if (a !== 'setVolume' && a !== 'seek') app.log.info(`session: ${me.name} -> ${target.name}: ${a}`);
          if (target.kind === 'server') {
            const rawId = typeof msg.command?.deviceId === 'string' ? msg.command.deviceId : (a === 'transfer' ? '' : loadSession(db, me.uid).device?.id || '');
            const actualId = physicalDeviceId(rawId, me.role === 'admin');
            if (!actualId || !deviceAllowed(me.uid, me.role, me.ip || null, actualId)) { denyDevice(me, rawId); acknowledge('denied'); break; }
            const command = { ...msg.command, deviceId: actualId };
            if (a === 'transfer') { void transferViaTv(me, target, command); acknowledge('accepted'); break; }
            send(target, { type: 'command', from: me.id, command });
            acknowledge('accepted');
            break;
          }
          if (target.open && !target.open()) { acknowledge('unavailable'); break; }
          send(target, { type: 'command', from: me.id, command: msg.command });
          acknowledge('accepted');
        } else acknowledge('unavailable');
        break;
      }
      case 'like': {
        if (typeof msg.itemId !== 'string' || !msg.itemId) break;
        const liked = !!msg.liked;
        if (liked) db.prepare('INSERT INTO likes (user_id, track_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(me.uid, msg.itemId, now); else db.prepare('DELETE FROM likes WHERE user_id = ? AND track_id = ?').run(me.uid, msg.itemId);
        for (const c of ofUser(me.uid)) send(c, { type: 'like', itemId: msg.itemId, liked, at: now });
        break;
      }
      case 'offset': {
        // A speaker's measured visualizer offset (seconds). The stored set
        // reaches everyone on their next hello; the live update only goes
        // to this account's clients. Only ids shaped like our speaker ids
        // are persisted (the kv store is not a free-form dump).
        if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 128 || !/^(cast|bluos|bridge|upnp|airplay|roku|server-device):/.test(msg.id)) break;
        const physical = physicalDeviceId(msg.id, me.role === 'admin');
        if (physical && !deviceAllowed(me.uid, me.role, me.ip || null, physical)) { denyDevice(me, msg.id); break; }
        const storedId = physical || msg.id;
        const offset = Number.isFinite(msg.offset) ? Math.max(-5, Math.min(5, msg.offset)) : null;
        if (offset == null) db.prepare('DELETE FROM kv WHERE k = ?').run(`offset:${storedId}`); else db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(`offset:${storedId}`, String(offset));
        for (const c of ofUser(me.uid)) {
          if (physical && !deviceAllowed(c.uid, c.role, c.ip || null, physical)) continue;
          send(c, { type: 'offset', id: physical ? publicDeviceId(physical, c.role === 'admin') : msg.id, offset });
        }
        break;
      }
      case 'prefs': for (const c of ofUser(me.uid)) if (c.id !== me.id) send(c, { type: 'prefs', prefs: msg.prefs || {} }); break;
      case 'sleep': {
        // { minutes } from now, { endOfTrack: true }, or { off: true }. The
        // player that finished the track with endOfTrack set reports done.
        const min = Number(msg.minutes);
        if (msg.endOfTrack === true) setSleep(me.uid, { at: null, endOfTrack: true }, 'set');
        else if (Number.isFinite(min) && min > 0 && min <= 24 * 60) setSleep(me.uid, { at: now + Math.round(min * 60000), endOfTrack: false }, 'set');
        else setSleep(me.uid, null, msg.done ? 'end of track' : `turned off on ${me.name}`);
        break;
      }
      case 'diag': {
        // A page's own report, a few KB at most, not more than one every 10 s.
        const now = Date.now();
        if (now - (me._lastDiag || 0) < 10000) break;
        let data = msg.data || {};
        try { if (JSON.stringify(data).length > 16384) data = { truncated: true }; } catch { data = {}; }
        me._lastDiag = now;
        app.log.info({ client: me.name, diag: data }, 'diag'); break;
      }
    }
  };

  // Shutdown: the sockets are about to go, and with them the sound. Each
  // session one of them holds is paused where it is (what its close would
  // do, which may come after the database is closed), and every save still
  // waiting for its debounce is written before the server is gone.
  const sockets = new Set<Client>(); // this server's signed-in sockets
  app.addHook('preClose', async () => {
    for (const c of sockets) {
      const s = sessions.get(c.uid);
      if (!s || s.active !== c.id) continue;
      s.positionMs = positionNow(s); s.anchorAt = Date.now(); s.playing = false; s.active = null; s.rev++; s.updatedAt = Date.now(); saveSession(db, c.uid, s, log);
    }
    flushSaves();
  });

  // Message types a client may send; anything else is dropped unparsed into handle().
  const KNOWN = new Set(['ping', 'devices', 'queue', 'nowplaying', 'claim', 'command', 'like', 'offset', 'prefs', 'diag', 'sleep']);
  app.get('/api/ws', { websocket: true }, (ws, req) => {
    const net = networkOf(req);
    let self: Client | null = null;
    const timeout = setTimeout(() => { if (!self) ws.close(4001, 'auth timeout'); }, 10000);
    // Liveness: ping every 30 s; a socket that cannot pong within 10 s is dead.
    let pongWait: NodeJS.Timeout | null = null;
    const heartbeat = setInterval(() => {
      if (pongWait) return; // still owed a pong from the last ping
      try { ws.ping(); } catch { return; }
      pongWait = setTimeout(() => { try { ws.terminate(); } catch { /* gone */ } }, 10000);
    }, 30000);
    ws.on('pong', () => { if (pongWait) clearTimeout(pongWait); pongWait = null; });
    ws.on('message', (raw: Buffer | string) => {
      // No frame we send or expect comes near 1 MiB: close before even parsing one.
      const len = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length;
      if (len > WS_MAX_PAYLOAD) { ws.close(1009, 'too large'); return; }
      // Before hello (anyone can open this socket) only a small frame is
      // parsed at all; after it, only the queue may be big.
      if (!self && len > 2048) { ws.close(1009, 'too large'); return; }
      let msg: any; try { msg = JSON.parse(String(raw)); } catch { return; }
      if (self && msg && msg.type !== 'queue' && len > 64 * 1024) {
        // Older clients may hand off an oversized queue. Bound the transfer
        // before forwarding and keep the regular command limit for everything else.
        if (msg.type !== 'command' || msg.command?.action !== 'transfer'
          || !Array.isArray(msg.command.trackIds)
          || (msg.command.original != null && !Array.isArray(msg.command.original))
          || (msg.command.queued != null && !Array.isArray(msg.command.queued))) return;
        msg.command = boundTransfer(msg.command);
        if (Buffer.byteLength(JSON.stringify(msg)) > 64 * 1024) return;
      }
      // Anyone can open this socket before signing in: a frame that is not an
      // object ('null', a number) or a token that is not a string used to throw
      // in this listener, and an uncaught throw takes the whole server down.
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      if (!self) {
        if (msg.type !== 'hello' || typeof msg.token !== 'string' || !msg.token || msg.token.length > 256) return;
        const who = userByToken(db, msg.token);
        if (!who || who.tokenKind === 'speaker') { ws.close(4003, 'bad token'); return; }
        if (who.must_change_pw) { ws.close(4003, 'password change required'); return; }
        clearTimeout(timeout);
        const kind = String(msg.kind || 'web').slice(0, 20);
        let id = typeof msg.clientId === 'string' && /^[\w-]{4,64}$/.test(msg.clientId) && !msg.clientId.startsWith('server:') ? msg.clientId : `c_${Math.random().toString(36).slice(2)}`;
        const instance = typeof msg.instance === 'string' ? msg.instance.slice(0, 64) : null;
        let prev = clients.get(id);
        // An id held by another account is never evicted: the id is simply
        // taken, and the newcomer gets a suffixed one of its own.
        if (prev && prev.uid !== who.id) { id = `${id.slice(0, 55)}-${Math.random().toString(36).slice(2, 8)}`; prev = undefined; }
        // Same stored id from a different, still-connected page (a second tab
        // of the same browser): that is another player, not a reconnect. It
        // gets an id of its own instead of replacing the first, which would
        // reconnect, replace this one back, and so on every second.
        // Pages from before the instance id (a tab nobody reloaded) cannot say
        // which page they are: a socket that is still open and heard from in
        // the last 30 s (pings go every 25 s) is taken to be another page too.
        // A real reconnect finds its old socket closed, or silent.
        const otherPage = instance && prev?.instance ? prev.instance !== instance : Date.now() - (prev?.lastSeen ?? 0) < 30000;
        if (prev && prev !== self && prev.open?.() && otherPage) {
          id = `${id.slice(0, 55)}-${Math.random().toString(36).slice(2, 8)}`; prev = undefined;
        }
        if (prev && prev !== self) { try { prev.close(); } catch { /* gone */ } clients.delete(id); }
        // Each client names itself (the desktop its machine, the phone app its
        // model, a browser "Safari on Mac"); a name already taken by another
        // of the account's clients gets a number ("Safari on Mac (2)").
        const base = String(msg.name || 'Web Player').trim().slice(0, 56) || 'Web Player';
        const used = new Set(ofUser(who.id).filter((c) => c.id !== id).map((c) => c.name));
        let name = base; for (let n = 2; used.has(name); n += 1) name = `${base} (${n})`;
        const form = ['desktop', 'laptop', 'phone', 'tablet', 'tv'].includes(msg.form) ? msg.form : null;
        self = { id, uid: who.id, net, name, kind, role: who.role, form, instance, ip: ipOf(req), auditReq: req, token: msg.token, open: () => ws.readyState === 1, canPlay: msg.canPlay !== false, devices: [], nowPlaying: null, queue: null, lastSeen: Date.now(), send: wsSend(ws), close: () => ws.close(4000, 'replaced'), kick: (code, reason) => ws.close(code, reason) };
        clients.set(id, self); sockets.add(self);
        serverClientFor(who.id);
        const s = loadSession(db, who.id);
        send(self, { type: 'hello-ok', clientId: id, userId: who.id, offsets: offsetsFor(self), now: Date.now(), sleep: sleepOut(who.id), web: opts.webBuild || null });
        broadcastRoster(who.id);
        for (const c of ofUser(who.id)) if (c.id !== id && c.queue) send(self, { type: 'queue', from: c.id, queue: c.queue });
        if (!s.active) { const sm = sessionMsg(s, self); if (sm) send(self, sm); }
        return;
      }
      if (typeof msg.type !== 'string' || !KNOWN.has(msg.type)) return;
      // One bad message must never cost everyone's music: it is dropped and logged.
      try { handle(self, msg); } catch (e: any) { app.log.warn(`session: ${self.name}: ${msg.type} message failed: ${e?.message}`); }
    });
    ws.on('close', () => {
      clearTimeout(timeout);
      clearInterval(heartbeat); if (pongWait) clearTimeout(pongWait);
      if (!self) return;
      sockets.delete(self);
      if (clients.get(self.id) !== self) return; // replaced by a reconnect of the same client id
      clients.delete(self.id);
      plays.close(self.id);
      const s = loadSession(db, self.uid);
      if (s.active === self.id) {
        // Another of the account's devices still making sound (it was playing
        // while this one held the session, say a phone closed while the
        // laptop plays) takes the session over instead of everything pausing.
        const still = ofUser(self.uid).find((c) => c.kind !== 'homeassistant' && c.nowPlaying?.playing && Date.now() - c.lastSeen < 60000);
        if (still) {
          app.log.info(`session: ${self.name} disconnected while active; ${still.name} is playing and keeps the session`);
          s.active = still.id; s.rev++; s.updatedAt = Date.now(); saveSession(db, self.uid, s, log);
        } else {
          // The sound stopped with it: freeze the clock and remember where it was.
          app.log.info(`session: ${self.name} disconnected while active; session paused`);
          s.positionMs = positionNow(s); s.anchorAt = Date.now(); s.playing = false; s.active = null; s.rev++; s.updatedAt = Date.now(); saveSession(db, self.uid, s, log);
          for (const c of ofUser(self.uid)) { const sm = sessionMsg(s, c); if (sm) send(c, sm); }
        }
      }
      broadcastRoster(self.uid);
    });
    ws.on('error', () => {});
  });

  // Same state over plain HTTP (a client with no socket yet, tests).
  app.get('/api/session', { preHandler: (app as any).requireUser }, async (req) => {
    const s = loadSession(db, req.user!.id);
    const { queueItems, ...rest } = s; void queueItems;
    const session: any = { ...rest, positionMs: positionNow(s), anchorAt: Date.now() };
    if (s.active === `server:${req.user!.id}` && s.device?.id && !deviceAllowed(req.user!.id, req.user!.role, ipOf(req), s.device.id)) session.device = { id: 'unavailable', name: 'Device unavailable', kind: 'unavailable' };
    return { session, clients: ofUser(req.user!.id).filter((c) => c.kind !== 'server').map((c) => ({ id: c.id, name: c.name, kind: c.kind, canPlay: c.canPlay, lastSeen: c.lastSeen })), now: Date.now() };
  });
}
