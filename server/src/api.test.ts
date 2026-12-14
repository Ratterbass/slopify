import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { buildServer } from './app.js';
import WebSocket from 'ws';
import { scanLibrary } from './scanner.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const MUSIC = path.resolve(process.env.MUSIC_DIR || path.join(process.cwd(), '..', 'fixtures', 'music'));
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-api-'));
let app: Awaited<ReturnType<typeof buildServer>>; let tok = '';
const get = (url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${tok}` } });
const send = (method: any, url: string, payload?: any) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${tok}` } });

beforeAll(async () => {
  app = await buildServer({ dataDir: DATA, musicDir: MUSIC });
  await scanLibrary((app as any).db, { musicDir: MUSIC, dataDir: DATA });
  tok = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'admin' } })).json().token;
  // the seeded admin/admin is locked to the password-change route until it changes
  await app.inject({ method: 'POST', url: '/api/auth/password', payload: { password: 'admin test password' }, headers: { authorization: `Bearer ${tok}` } });
  // These API tests exercise the selected transcode profiles explicitly.
  await app.inject({ method: 'PATCH', url: '/api/prefs', payload: { preserveLossy: false }, headers: { authorization: `Bearer ${tok}` } });
}, 120000);
afterAll(async () => { await app.close(); });

describe('library API', () => {
  it('accepts a separate Slopify token when Authorization belongs to an upstream Access proxy', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/auth/me', headers: {
      authorization: 'Bearer cloudflare-managed-oauth-token', 'x-slopify-token': tok,
    } });
    expect(r.statusCode).toBe(200);
    expect(r.json().name).toBe('admin');
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: {
      authorization: 'Bearer cloudflare-managed-oauth-token', 'x-slopify-token': 'invalid',
    } })).statusCode).toBe(401);
  });
  it('lists albums and artists in one query each', async () => {
    const a = (await get('/api/albums?limit=3')).json(); expect(a.total).toBe(5); expect(a.items.length).toBe(3); expect(a.items[0].cover).toBeTruthy();
    const r = (await get('/api/artists')).json(); expect(r.items.find((x: any) => x.name === 'The Fixture Band').albumCount).toBe(2);
  });
  it('album detail carries ordered tracks; artist detail carries albums', async () => {
    const a = (await get('/api/albums?limit=100')).json().items.find((x: any) => x.name === 'First Light');
    const d = (await get(`/api/albums/${a.id}`)).json(); expect(d.tracks.length).toBe(8); expect(d.tracks[0].trackNo).toBe(1);
    const art = (await get(`/api/artists/${a.artistId}`)).json(); expect(art.albums.length).toBe(2);
    expect((await get('/api/albums/nope')).statusCode).toBe(404);
  });
  it('searches by prefix across tracks, albums and artists', async () => {
    const s = (await get('/api/search?q=harb')).json(); expect(s.tracks.length).toBeGreaterThan(0); expect(s.tracks[0].title.toLowerCase()).toContain('harbour');
    expect((await get('/api/search?q=fixture')).json().artists[0].name).toBe('The Fixture Band');
    // album + artist words together still find the album
    const both = (await get('/api/search?q=first%20light%20fixture')).json(); expect(both.albums[0].name).toBe('First Light');
    expect((await get('/api/search?q=')).json().tracks).toEqual([]);
  });
  it('serves lyrics and immutable artwork', async () => {
    const withL = ((app as any).db.prepare('SELECT track_id FROM lyrics LIMIT 1').get() as any).track_id;
    const l = (await get(`/api/lyrics/${withL}`)).json(); expect(l.kind).toBe('synced'); expect(l.lines[0].text).toMatch(/line 1/);
    const cover = (await get('/api/albums?limit=1')).json().items[0].cover;
    const img = await app.inject({ method: 'GET', url: `/api/art/${cover}/320.webp` });
    expect(img.statusCode).toBe(200); expect(img.headers['content-type']).toBe('image/webp'); expect(img.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ method: 'GET', url: `/api/art/${cover}/999.jpg` })).statusCode).toBe(200); // nearest size
  });
  it("an album's and a playlist's radio: one of their songs leads, the rest go with them", async () => {
    const a = (await get('/api/albums?limit=100')).json().items.find((x: any) => x.name === 'First Light');
    const songs = (await get(`/api/albums/${a.id}`)).json().tracks.map((t: any) => t.id);
    const r = await get(`/api/tracks/${a.id}/mix?limit=10`); expect(r.statusCode).toBe(200);
    const items = r.json().items; expect(items.length).toBeGreaterThan(1); expect(songs).toContain(items[0].id);
    expect(items.slice(1).filter((t: any) => songs.includes(t.id))).toEqual([]);
    const pid = (await send('POST', '/api/playlists', { name: 'radio seed' })).json().id;
    expect((await send('POST', `/api/playlists/${pid}/tracks`, { trackIds: songs.slice(0, 2) })).statusCode).toBe(200);
    const p = (await get(`/api/tracks/${pid}/mix?limit=10`)).json().items; expect(songs.slice(0, 2)).toContain(p[0].id);
    expect((await get('/api/tracks/nope/mix')).statusCode).toBe(404);
  });
  it('requires a login', async () => { expect((await app.inject({ method: 'GET', url: '/api/albums' })).statusCode).toBe(401); });
  it('keeps tour preferences and artist mutes private and capability-gates profile routes', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/me/tours/settings' })).statusCode).toBe(401);
    const settings = await get('/api/me/tours/settings');
    expect(settings.json()).toMatchObject({ enabled: true, includeFollows: true, includeLikedTracks: true, includeFeatured: false });
    const saved = await send('PUT', '/api/me/tours/settings', { countryCode: 'DE', city: 'Berlin', radiusKm: 70, includeFeatured: true });
    expect(saved.json()).toMatchObject({ countryCode: 'DE', city: 'Berlin', radiusKm: 70, includeFeatured: true });
    const artist = (await get('/api/artists?limit=1')).json().items[0];
    expect((await send('PUT', `/api/me/tours/mutes/${artist.id}`)).json()).toEqual({ muted: true });
    expect((await get('/api/me/tours/tracked-artists')).json().muted).toContain(artist.id);
    expect((await send('DELETE', `/api/me/tours/mutes/${artist.id}`)).json()).toEqual({ muted: false });
    expect((await get(`/api/artists/${artist.id}/profile`)).statusCode).toBe(404);
    expect((await get(`/api/artists/${artist.id}/tours`)).statusCode).toBe(404);
    const upcoming = await get('/api/me/tours/upcoming');
    expect(upcoming.headers.etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect((await app.inject({ method: 'GET', url: '/api/me/tours/upcoming', headers: { authorization: `Bearer ${tok}`, 'if-none-match': upcoming.headers.etag! } })).statusCode).toBe(304);
  });
  it('browse tiles and a genre hub keep their shapes (and the tracks answer is cached)', async () => {
    const b = (await get('/api/browse')).json();
    expect(Array.isArray(b.tiles)).toBe(true); expect(b.tiles.length).toBeGreaterThan(0);
    const name = b.tiles[0].name;
    const hub = (await get(`/api/genres/${encodeURIComponent(name)}`)).json();
    expect(hub.name).toBe(name); expect(hub.albumCount).toBeGreaterThan(0); expect(Array.isArray(hub.topArtists)).toBe(true);
    const t = (await get(`/api/genres/${encodeURIComponent(name)}/tracks`)).json();
    expect(t.items.length).toBeGreaterThan(0);
    expect(Object.keys(t.items[0])).toContain('albumId');
    expect((t.items[0] as any)._n).toBeUndefined(); // the play-count helper never leaks
    expect((await get(`/api/genres/${encodeURIComponent(name)}/tracks`)).json()).toEqual(t); // cached answer, same shape
    const mix = (await get(`/api/genres/${encodeURIComponent(name)}/mix`)).json();
    expect(mix.items.length).toBeGreaterThan(0);
  });
});

describe('streaming', () => {
  it('reports the server-selected delivery format for original, progressive, and HLS routes', async () => {
    const album = (await get('/api/albums?limit=1')).json().items[0];
    const tid = (await get(`/api/albums/${album.id}`)).json().tracks[1].id;
    const source = (await get(`/api/tracks/${tid}`)).json().format;
    expect((await get(`/api/stream/${tid}/quality?mode=file`)).json().format).toEqual(source);
    expect((await get(`/api/stream/${tid}/quality?mode=chunked&bitrate=160000`)).json().format).toMatchObject({ codec: 'MP3', lossless: false, bitrate: 160000 });
    expect((await get(`/api/stream/${tid}/quality?mode=hls&max=aac-160`)).json().format).toMatchObject({ codec: 'AAC', lossless: false, bitrate: 160000 });
    expect((await get(`/api/stream/${tid}/quality?mode=invalid`)).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/stream/${tid}/quality?mode=file` })).statusCode).toBe(401);
  });
  it('reports the same mobile quality profile selected by the HLS stream route', async () => {
    const album = (await get('/api/albums?limit=1')).json().items[0];
    const tid = (await get(`/api/albums/${album.id}`)).json().tracks[1].id;
    const headers = { authorization: `Bearer ${tok}`, 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' };
    await app.inject({ method: 'PATCH', url: '/api/prefs', payload: { phoneQuality: 'normal' }, headers });
    try {
      const actual = await app.inject({ method: 'GET', url: `/api/stream/${tid}/quality?mode=hls&max=aac-320`, headers });
      expect(actual.statusCode).toBe(200);
      expect(actual.json().format).toMatchObject({ codec: 'AAC', lossless: false, bitrate: 160000 });
      const playlist = await app.inject({ method: 'GET', url: `/api/stream/${tid}/hls/master.m3u8?max=aac-320`, headers });
      expect(playlist.statusCode).toBe(200);
      expect(playlist.body).toContain('aac-160/index.m3u8');
    } finally {
      await app.inject({ method: 'PATCH', url: '/api/prefs', payload: { phoneQuality: 'high' }, headers });
    }
  });
  it('uses the 320 kbps mobile transcode fallback when a user has no phone quality preference', async () => {
    const album = (await get('/api/albums?limit=1')).json().items[0];
    const tid = (await get(`/api/albums/${album.id}`)).json().tracks[1].id;
    const db = (app as any).db;
    const uid = `mobile-default-${Date.now()}`;
    const token = `mobile-default-token-${Date.now()}`;
    db.prepare("INSERT INTO users (id,name,pass_hash,role,created) VALUES (?,?,'x','user',?)").run(uid, uid, Date.now());
    db.prepare('INSERT INTO tokens (token,user_id,device,kind,created,last_seen) VALUES (?,?,?,\'phone\',?,?)').run(token, uid, 'test phone', Date.now(), Date.now());
    db.prepare('INSERT INTO prefs (user_id,json,updated) VALUES (?,?,?)').run(uid, JSON.stringify({ preserveLossy: false }), Date.now());
    const headers = { authorization: `Bearer ${token}`, 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' };
    const quality = await app.inject({ method: 'GET', url: `/api/stream/${tid}/quality?mode=hls&max=aac-160`, headers });
    expect(quality.statusCode).toBe(200);
    expect(quality.json().format).toMatchObject({ codec: 'AAC', lossless: false, bitrate: 320000 });
    const master = await app.inject({ method: 'GET', url: `/api/stream/${tid}/hls/master.m3u8?max=aac-160`, headers });
    expect(master.statusCode).toBe(200);
    expect(master.body).toContain('aac-320/index.m3u8');
    expect(master.body).not.toContain('aac-160/index.m3u8');
    db.prepare('DELETE FROM tokens WHERE token=?').run(token);
    db.prepare('DELETE FROM prefs WHERE user_id=?').run(uid);
    db.prepare('DELETE FROM users WHERE id=?').run(uid);
  });
  it('serves the original with byte ranges', async () => {
    const t = (await get('/api/albums?limit=1')).json().items[0];
    const id = (await get(`/api/albums/${t.id}`)).json().tracks[0].id;
    const full = await get(`/api/stream/${id}`); expect(full.statusCode).toBe(200); expect(full.headers['accept-ranges']).toBe('bytes'); expect(full.headers['content-type']).toBe('audio/mpeg');
    const part = await app.inject({ method: 'GET', url: `/api/stream/${id}?token=${tok}`, headers: { range: 'bytes=0-99' } });
    expect(part.statusCode).toBe(206); expect(part.headers['content-length']).toBe('100'); expect(part.headers['content-range']).toMatch(/^bytes 0-99\//);
    expect((await app.inject({ method: 'GET', url: `/api/stream/${id}?token=${tok}`, headers: { range: 'bytes=999999999-' } })).statusCode).toBe(416);
    // BluOS seeks with bytes=N-SIZE (one past the end): clamped, not refused
    const size = Number(full.headers['content-length']);
    const blu = await app.inject({ method: 'GET', url: `/api/stream/${id}?token=${tok}`, headers: { range: `bytes=${size - 50}-${size}` } });
    expect(blu.statusCode).toBe(206); expect(blu.headers['content-range']).toBe(`bytes ${size - 50}-${size - 1}/${size}`);
    // a suffix longer than the file (bytes=-N, N > size): the whole thing, not a 500
    const suf = await app.inject({ method: 'GET', url: `/api/stream/${id}?token=${tok}`, headers: { range: 'bytes=-999999999' } });
    expect(suf.statusCode).toBe(206); expect(suf.headers['content-range']).toBe(`bytes 0-${size - 1}/${size}`); expect(suf.headers['content-length']).toBe(String(size));
  });
  it('answers an open-ended range in pieces when the player asks (chunk), bounded ranges as asked', async () => {
    const t = (await get('/api/albums?limit=1')).json().items[0];
    const id = (await get(`/api/albums/${t.id}`)).json().tracks[0].id;
    const size = Number((await get(`/api/stream/${id}`)).headers['content-length']);
    const at = (range: string, q = '') => app.inject({ method: 'GET', url: `/api/stream/${id}?token=${tok}${q}`, headers: { range } });
    expect(size).toBeGreaterThan(40000);
    // Not asked: the whole rest, as before (speakers, HA, Safari).
    expect((await at('bytes=100-')).headers['content-range']).toBe(`bytes 100-${size - 1}/${size}`);
    // Asked: one piece (16 KiB is the smallest a client can ask for), then the next from where it ended.
    const a = await at('bytes=0-', '&chunk=16384');
    expect(a.statusCode).toBe(206); expect(a.headers['content-range']).toBe(`bytes 0-16383/${size}`); expect(a.headers['content-length']).toBe('16384');
    const b = await at('bytes=16384-', '&chunk=16384');
    expect(b.headers['content-range']).toBe(`bytes 16384-32767/${size}`);
    expect(Buffer.concat([a.rawPayload, b.rawPayload]).equals((await at('bytes=0-32767')).rawPayload)).toBe(true);
    // The last piece ends at the file's end; a bounded range and a suffix are answered as asked.
    expect((await at(`bytes=${size - 100}-`, '&chunk=16384')).headers['content-range']).toBe(`bytes ${size - 100}-${size - 1}/${size}`);
    expect((await at('bytes=0-29999', '&chunk=16384')).headers['content-length']).toBe('30000');
    expect((await at('bytes=-30000', '&chunk=16384')).headers['content-length']).toBe('30000');
    // chunk=1: the default piece, 2 MiB (the fixture is smaller: all of it).
    expect((await at('bytes=0-', '&chunk=1')).headers['content-range']).toBe(`bytes 0-${Math.min(size, 2 << 20) - 1}/${size}`);
  });
  it('streams lossless as ALAC in fragmented MP4: one rung, init segment, no whole file', async () => {
    const id = (await get('/api/albums?limit=1')).json().items[0];
    const tid = (await get(`/api/albums/${id.id}`)).json().tracks[0].id;
    const master = (await get(`/api/stream/${tid}/hls/master.m3u8?max=alac&norm=track&token=${tok}`)).body;
    expect(master.match(/^[^#].*$/gm)).toEqual([`alac/index.m3u8?token=${tok}&abr=1`]);
    expect(master).toContain('CODECS="alac"');
    const pl = await get(`/api/stream/${tid}/hls/alac/index.m3u8?token=${tok}`);
    expect(pl.statusCode).toBe(200);
    expect(pl.body).toContain(`#EXT-X-MAP:URI="init.mp4?token=${tok}"`);
    expect(pl.body).toMatch(new RegExp(`^s0000\\.m4s\\?token=${tok}$`, 'm'));
    expect(pl.body).toContain('#EXT-X-ENDLIST');
    const init = await get(`/api/stream/${tid}/hls/alac/init.mp4`); expect(init.statusCode).toBe(200); expect(init.headers['content-type']).toBe('video/mp4');
    const seg = await get(`/api/stream/${tid}/hls/alac/s0000.m4s`); expect(seg.statusCode).toBe(200); expect(seg.headers['content-type']).toBe('video/iso.segment');
    expect(seg.rawPayload.length).toBeGreaterThan(1000);
    expect((await get(`/api/stream/${tid}/hls/alac/s0000.ts`)).statusCode).toBe(404);
    expect((await get(`/api/stream/${tid}/hls/alacg-3/index.m3u8`)).statusCode).toBe(404);
    expect((await get(`/api/stream/${tid}/whole/alac`)).statusCode).toBe(404);
  });
  it('transcodes to HLS, once, and serves segments', async () => {
    const id = (await get('/api/albums?limit=1')).json().items[0];
    const tid = (await get(`/api/albums/${id.id}`)).json().tracks[1].id;
    const pl = await get(`/api/stream/${tid}/hls/aac-160/index.m3u8?token=${tok}`);
    expect(pl.statusCode).toBe(200); expect(pl.body).toContain('#EXTM3U'); expect(pl.body).toMatch(/s0000\.ts\?token=/);
    const seg = await get(`/api/stream/${tid}/hls/aac-160/s0000.ts`); expect(seg.statusCode).toBe(200); expect(seg.headers['content-type']).toBe('video/mp2t');
    await new Promise((r) => setTimeout(r, 1500));
    const again = await get(`/api/stream/${tid}/hls/aac-160/index.m3u8`); expect(again.body).toContain('#EXT-X-ENDLIST');
    expect(fs.existsSync(path.join(DATA, 'transcodes', tid, 'aac-160', 'done'))).toBe(true);
    expect((await get(`/api/stream/${tid}/hls/mp3-999/index.m3u8`)).statusCode).toBe(404);
  }, 60000);
  it('offers only the chosen quality, carrying the token', async () => {
    const id = (await get('/api/albums?limit=1')).json().items[0];
    const tid = (await get(`/api/albums/${id.id}`)).json().tracks[1].id;
    const top = (await get(`/api/stream/${tid}/hls/master.m3u8?max=aac-320&token=${tok}`)).body;
    expect(top.match(/^aac-\d+/gm)).toEqual(['aac-320']);
    expect(top).toContain(`aac-320/index.m3u8?token=${tok}&abr=1`);
    expect((await get(`/api/stream/${tid}/hls/master.m3u8?max=aac-160`)).body.match(/^aac-\d+/gm)).toEqual(['aac-160']);
    expect((await get('/api/stream/nope/hls/master.m3u8')).statusCode).toBe(404);
  });
  it('normalization: measures a song, reports its gains, and bakes the gain into a phone transcode', async () => {
    const al = (await get('/api/albums?limit=1')).json().items[0];
    const tid = (await get(`/api/albums/${al.id}`)).json().tracks[2].id;
    expect((await get(`/api/albums/${al.id}`)).json().tracks[2].gain).toEqual({ track: null, album: null });
    // Not measured yet: the plain stream, and the song is queued for measuring.
    const before = (await get(`/api/stream/${tid}/hls/master.m3u8?max=aac-160&norm=track`)).body;
    expect(before.match(/^aac-\d+[^/]*/gm)).toEqual(['aac-160']);
    expect(await (app as any).measureTrack(tid)).toBe(true);
    const row = (await get(`/api/albums/${al.id}`)).json().tracks[2];
    // The fixtures are quiet sine tones (about -21 LUFS): turned up.
    expect(row.gain.track).toBeGreaterThan(3);
    expect(row.gain.album).toBeGreaterThan(3);
    const g = row.gain.track;
    const variant = `aac-160g${g.toFixed(1).replace(/\.0$/, '')}`;
    const master = (await get(`/api/stream/${tid}/hls/master.m3u8?max=aac-160&norm=track`)).body;
    expect(master).toContain(`${variant}/index.m3u8`);
    // Without norm: no gain.
    expect((await get(`/api/stream/${tid}/hls/master.m3u8?max=aac-160`)).body).not.toContain('g');
    // The variant really is louder than the plain transcode, by the gain.
    const whole = async (p: string) => {
      const r = await get(`/api/stream/${tid}/whole/${p}`); expect(r.statusCode).toBe(200);
      const f = path.join(DATA, `w-${p}.m4a`); fs.writeFileSync(f, r.rawPayload);
      const { measure } = await import('./loudness.js');
      const { spawn } = await import('node:child_process');
      return measure((pre, post) => spawn('ffmpeg', ['-nostdin', ...pre, '-i', f, ...post], { stdio: ['ignore', 'ignore', 'pipe'] }) as any);
    };
    const plain = await whole('aac-160');
    const louder = await whole(`aac-160?norm=track`);
    expect(louder.loudness! - plain.loudness!).toBeCloseTo(g, 0);
    expect(fs.existsSync(path.join(DATA, 'transcodes', tid, variant, 'done'))).toBe(true);
    // A gain the server would not choose is refused: no filling the cache with variants.
    expect((await get(`/api/stream/${tid}/hls/aac-160g-3/index.m3u8`)).statusCode).toBe(404);
    expect((await get(`/api/stream/${tid}/whole/aac-160g11`)).statusCode).toBe(404);
  }, 60000);
});

describe('public shares', () => {
  it('applies saved user share defaults only where the client omitted options', async () => {
    const db = (app as any).db;
    const adminId = (db.prepare("SELECT id FROM users WHERE name='admin'").get() as any).id;
    const oldPrefs = db.prepare('SELECT json FROM prefs WHERE user_id=?').get(adminId) as any;
    const album = (await get('/api/albums?limit=1')).json().items[0];
    const trackId = (await get(`/api/albums/${album.id}`)).json().tracks[0].id;
    const settings = { expiryDays: 12, allowDownload: true, allowOriginal: true, showSharedBy: false, maxPlays: 4 };
    expect((await send('PATCH', '/api/prefs', { shareDefaults: settings })).statusCode).toBe(200);
    expect((await send('PATCH', '/api/prefs', { shareDefaults: { ...settings, expiryDays: 0 } })).statusCode).toBe(400);
    const made = await send('POST', '/api/shares', { resourceType: 'track', resourceId: trackId });
    expect(made.statusCode).toBe(200);
    expect(made.json().allowDownload).toBe(true);
    expect(made.json().allowOriginal).toBe(true);
    expect(made.json().maxPlays).toBe(4);
    expect(made.json().expiresAt).toBeGreaterThan(Date.now() + 11 * 86400000);
    expect((await app.inject({ method: 'GET', url: `/share/api/${made.json().token}` })).json().share.sharedBy).toBeNull();
    const explicit = await send('POST', '/api/shares', { resourceType: 'track', resourceId: trackId, expiresAt: Date.now() + 86400000, allowDownload: false, allowOriginal: false, maxPlays: null });
    expect(explicit.json().allowDownload).toBe(false);
    expect(explicit.json().allowOriginal).toBe(false);
    expect(explicit.json().maxPlays).toBeNull();
    const listed = (await get('/api/shares')).json().items.find((x: any) => x.id === explicit.json().id);
    expect(listed.itemTitle).toBeTruthy();
    expect(listed.itemTitle).not.toBe(trackId);
    if (oldPrefs) db.prepare('UPDATE prefs SET json=?,updated=? WHERE user_id=?').run(oldPrefs.json, Date.now(), adminId);
    else db.prepare('DELETE FROM prefs WHERE user_id=?').run(adminId);
  });
  it('creates expiring scoped shares, tracks one play start, and hides unrelated tracks', async () => {
    const album = (await get('/api/albums?limit=100')).json().items[0];
    const ids = (await get(`/api/albums/${album.id}`)).json().tracks.map((t: any) => t.id);
    const unrelated = (await get('/api/albums?limit=100')).json().items.find((a: any) => a.id !== album.id);
    const otherId = (await get(`/api/albums/${unrelated.id}`)).json().tracks[0].id;
    const made = await send('POST', '/api/shares', { resourceType: 'track', resourceId: ids[0], expiresAt: Date.now() + 86400000 });
    expect(made.statusCode).toBe(200);
    const token = made.json().token;
    expect(token.length).toBeGreaterThanOrEqual(22);
    expect(made.json().allowDownload).toBe(false);
    const oldNativeLink = await app.inject({ method: 'GET', url: `/?track=${encodeURIComponent(ids[0])}` });
    expect(oldNativeLink.statusCode).toBe(200);
    expect(oldNativeLink.headers['content-type']).toContain('text/html');
    const listing = await app.inject({ method: 'GET', url: `/share/api/${token}` });
    expect(listing.statusCode).toBe(200);
    expect(listing.json().items.map((t: any) => t.id)).toEqual([ids[0]]);
    expect((await app.inject({ method: 'POST', url: `/share/api/${token}/play/${otherId}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/share/api/${token}/play/${ids[0]}` })).statusCode).toBe(200);
    const fresh = await app.inject({ method: 'POST', url: `/share/api/${token}/play/${ids[0]}` });
    expect(fresh.statusCode).toBe(200); // a separate play action counts once
    expect((await get('/api/shares')).json().items.find((s: any) => s.token === token).playCount).toBe(2);
    const expired = await send('PATCH', `/api/shares/${made.json().id}`, { expiresAt: Date.now() + 86400000, revoked: true });
    expect(expired.statusCode).toBe(200);
    const gone = await app.inject({ method: 'GET', url: `/share/api/${token}` });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toEqual({ error: 'unavailable' });
    expect((await app.inject({ method: 'GET', url: '/share/api/unknown' })).json()).toEqual(gone.json());
    const limited=await send('POST','/api/shares',{resourceType:'track',resourceId:ids[0],expiresAt:Date.now()+86400000,maxPlays:1});
    expect((await app.inject({method:'POST',url:`/share/api/${limited.json().token}/play/${ids[0]}`})).statusCode).toBe(200);
    expect((await app.inject({method:'GET',url:`/share/api/${limited.json().token}`})).statusCode).toBe(404);
    expect((await send('POST', '/api/shares', { resourceType: 'album', resourceId: album.id, expiresAt: Date.now() + 1000 * 86400000 })).statusCode).toBe(400);
  });
  it('uses the existing Argon2 password scheme and scopes the password cookie', async () => {
    const album = (await get('/api/albums?limit=1')).json().items[0];
    const made = await send('POST', '/api/shares', { resourceType: 'album', resourceId: album.id, expiresAt: Date.now() + 86400000, password: 'secret-share-pass' });
    const token = made.json().token;
    expect((await app.inject({ method: 'GET', url: `/share/api/${token}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/share/api/${token}/unlock`, payload: { password: 'wrong' } })).statusCode).toBe(401);
    const unlocked = await app.inject({ method: 'POST', url: `/share/api/${token}/unlock`, payload: { password: 'secret-share-pass' } });
    expect(unlocked.statusCode).toBe(200);
    expect(String(unlocked.headers['set-cookie'])).toContain(`Path=/share/api/${token}`);
  });
  it('keeps management private to the owner and requires admin for the global list', async () => {
    const db=(app as any).db, uid=`share-user-${Date.now()}`, userToken=`share-token-${Date.now()}`;
    db.prepare('INSERT INTO users(id,name,pass_hash,role,created) VALUES(?,?,?,?,?)').run(uid,uid,'unused','user',Date.now());
    db.prepare('INSERT INTO tokens(token,user_id,device,kind,created,last_seen) VALUES(?,?,?,?,?,?)').run(userToken,uid,'test','web',Date.now(),Date.now());
    const album=(await get('/api/albums?limit=1')).json().items[0];
    const made=await send('POST','/api/shares',{resourceType:'album',resourceId:album.id,expiresAt:Date.now()+86400000});
    const headers={authorization:`Bearer ${userToken}`};
    expect((await app.inject({method:'GET',url:'/api/shares',headers})).json().items).toEqual([]);
    expect((await app.inject({method:'GET',url:'/api/admin/shares',headers})).statusCode).toBe(403);
    expect((await app.inject({method:'PATCH',url:`/api/shares/${made.json().id}`,headers,payload:{description:'stolen'}})).statusCode).toBe(404);
    expect((await app.inject({method:'DELETE',url:`/api/shares/${made.json().id}`,headers})).statusCode).toBe(404);
    expect((await get('/api/admin/shares')).json().items.some((s:any)=>s.id===made.json().id && s.owner==='admin' && !!s.itemTitle)).toBe(true);
    expect((await app.inject({method:'GET',url:'/api/admin/shares'})).statusCode).toBe(401);
    db.prepare('DELETE FROM users WHERE id=?').run(uid);
    expect(db.prepare('SELECT 1 FROM shares WHERE owner_user_id=?').get(uid)).toBeUndefined();
  });
});

describe('likes, playlists, plays, home, prefs', () => {
  let ids: string[] = [];
  beforeAll(async () => { const a = (await get('/api/albums?limit=1')).json().items[0]; ids = (await get(`/api/albums/${a.id}`)).json().tracks.map((t: any) => t.id); });
  it('likes with timestamps and returns full rows', async () => {
    await send('PUT', `/api/likes/${ids[0]}`, { at: 1000 }); await send('PUT', `/api/likes/${ids[1]}`);
    const l = (await get('/api/likes?full=1')).json(); expect(Object.keys(l.at).length).toBe(2); expect(l.items[0].id).toBe(ids[1]); // newest first
    await send('DELETE', `/api/likes/${ids[1]}`); expect(Object.keys((await get('/api/likes')).json().at).length).toBe(1);
  });
  it('playlists: contains names the songs already there, so a client can ask before adding again', async () => {
    const p = (await send('POST', '/api/playlists', { name: 'Dupes', trackIds: [ids[0], ids[2]] })).json();
    // Each id once, in the order asked; a song not there and an unknown id are left out.
    const r = await send('POST', `/api/playlists/${p.id}/contains`, { trackIds: [ids[2], ids[1], ids[0], ids[2], 'nope'] });
    expect(r.statusCode).toBe(200); expect(r.json()).toEqual({ ids: [ids[2], ids[0]] });
    // Adding is unchanged: a song already there goes in again.
    await send('POST', `/api/playlists/${p.id}/tracks`, { trackIds: [ids[0]] });
    expect((await get(`/api/playlists/${p.id}`)).json().tracks.map((t: any) => t.id)).toEqual([ids[0], ids[2], ids[0]]);
    expect((await send('POST', `/api/playlists/${p.id}/contains`, { trackIds: [] })).statusCode).toBe(400);
    expect((await send('POST', '/api/playlists/pl_nope/contains', { trackIds: [ids[0]] })).statusCode).toBe(404);
    await send('DELETE', `/api/playlists/${p.id}`);
  });
  it('playlists: create, add, move, remove, rename, delete', async () => {
    const p = (await send('POST', '/api/playlists', { name: 'Road', trackIds: ids.slice(0, 3) })).json();
    await send('POST', `/api/playlists/${p.id}/tracks`, { trackIds: [ids[3]] });
    await send('POST', `/api/playlists/${p.id}/move`, { from: 3, to: 0 });
    let d = (await get(`/api/playlists/${p.id}`)).json(); expect(d.tracks.map((t: any) => t.id)).toEqual([ids[3], ids[0], ids[1], ids[2]]);
    await send('DELETE', `/api/playlists/${p.id}/tracks/1`);
    d = (await get(`/api/playlists/${p.id}`)).json(); expect(d.tracks.map((t: any) => t.id)).toEqual([ids[3], ids[1], ids[2]]); expect(d.cover).toBeTruthy();
    await send('PATCH', `/api/playlists/${p.id}`, { name: 'Road trip' });
    expect((await get('/api/playlists')).json().items[0].name).toBe('Road trip');
    await send('DELETE', `/api/playlists/${p.id}`); expect((await get(`/api/playlists/${p.id}`)).statusCode).toBe(404);
  });
  it('zips a playlist for offline: tagged m4a with cover, in order, plus an m3u8', async () => {
    const p = (await send('POST', '/api/playlists', { name: 'Plane / Trip', trackIds: [ids[1], ids[0]] })).json();
    const r = await get(`/api/playlists/${p.id}/zip`);
    expect(r.statusCode).toBe(200); expect(r.headers['content-type']).toBe('application/zip');
    const { unzipSync, strFromU8 } = await import('fflate');
    const files = unzipSync(r.rawPayload);
    const names = Object.keys(files).sort();
    expect(names.length).toBe(3); expect(names.every((n) => n.startsWith('Plane - Trip/'))).toBe(true);
    const songs = names.filter((n) => n.endsWith('.m4a'));
    expect(songs[0]).toMatch(/\/01 - /); expect(songs[1]).toMatch(/\/02 - /);
    const t1 = (await get(`/api/playlists/${p.id}`)).json().tracks[0];
    expect(songs[0]).toContain(t1.title);
    const m3u = strFromU8(files['Plane - Trip/Plane - Trip.m3u8']); expect(m3u.split('\n').filter((l) => l.endsWith('.m4a')).length).toBe(2);
    const out = path.join(DATA, 'zip-check.m4a'); fs.writeFileSync(out, files[songs[0]]);
    const probe = JSON.parse(require('node:child_process').execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', out]).toString());
    expect(probe.streams.find((s: any) => s.codec_type === 'audio').codec_name).toBe('aac');
    expect(probe.streams.some((s: any) => s.disposition?.attached_pic === 1)).toBe(true);
    expect(probe.format.tags.title).toBe(t1.title);
    expect(fs.readdirSync(path.join(DATA, 'tmp'))).toEqual([]); // temp files cleaned up
    expect((await get('/api/playlists/nope/zip')).statusCode).toBe(404);
    await send('DELETE', `/api/playlists/${p.id}`);
  }, 60000);
  it('records plays (deduped) and builds Home from them', async () => {
    expect((await send('POST', '/api/plays', { trackId: ids[0], at: 5000 })).json().dup).toBeUndefined();
    expect((await send('POST', '/api/plays', { trackId: ids[0], at: 5500 })).json().dup).toBe(true);
    await send('POST', '/api/plays', { trackId: ids[2], at: Date.now() });
    const h = (await get('/api/home')).json();
    expect(h.recentAlbums.length).toBe(1); expect(h.topTracks[0].id).toBe(ids[2]); expect(h.topTracks[0].plays).toBe(1); expect(h.newestAlbums.length).toBe(5);
    expect((await get('/api/history')).json().items[0].track.id).toBe(ids[2]);
  });
  it('streams ListenBrainz JSONL history in, exports it, and resets only the current user history', async () => {
    const db = (app as any).db;
    const userId = db.prepare('SELECT user_id FROM tokens WHERE token = ?').get(tok).user_id;
    db.prepare('DELETE FROM plays WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM play_events WHERE user_id = ?').run(userId);
    const track = db.prepare('SELECT id, title, artist FROM tracks WHERE id = ?').get(ids[0]);
    const at = Date.parse('2024-01-02T03:04:05Z');
    const listens = [
      { listened_at: at / 1000, track_metadata: { track_name: track.title, artist_name: track.artist, release_name: 'Album' } },
      { listened_at: at / 1000, track_metadata: { track_name: track.title, artist_name: track.artist, release_name: 'Album' } },
      { listened_at: at / 1000 + 1, track_metadata: { track_name: 'Missing track', artist_name: track.artist } },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n';
    const imported = await app.inject({ method: 'POST', url: '/api/history/import', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/x-ndjson' }, payload: listens });
    expect(imported.statusCode).toBe(200);
    expect(imported.json()).toMatchObject({ imported: 2, duplicates: 1, unmatched: 1, invalid: 0 });
    const historyPage = await get('/api/history?limit=10');
    expect(historyPage.json().listens).toHaveLength(2);
    expect(historyPage.json().listens.find((listen: any) => listen.title === 'Missing track')).toMatchObject({ inLibrary: false, albumId: null });
    expect((await get('/api/history?range=all')).json()).toMatchObject({ total: 2, streams: 2, uniqueTracks: 1 });
    const exported = await get('/api/history/export');
    expect(exported.headers['content-type']).toContain('application/x-ndjson');
    expect(exported.body).toContain('"listened_at":1704164645');
    expect(exported.body).toContain(track.title);
    expect(exported.body).toContain('Missing track');
    const archive = await get('/api/history/export/listenbrainz.zip');
    expect(archive.headers['content-type']).toContain('application/zip');
    const { unzipSync, strFromU8 } = await import('fflate');
    const files = unzipSync(archive.rawPayload);
    const jsonl = Object.values(files).find((bytes) => bytes.length > 0);
    expect(jsonl && strFromU8(jsonl)).toContain(track.title);
    const importedZip = await app.inject({ method: 'POST', url: '/api/history/import', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/zip' }, payload: archive.rawPayload });
    expect(importedZip.statusCode).toBe(200);
    expect(importedZip.json()).toMatchObject({ imported: 0, duplicates: 2, unmatched: 0 });
    const koitoExport = await get('/api/history/export/koito.json');
    expect(koitoExport.headers['content-type']).toContain('application/json');
    const koito = JSON.parse(koitoExport.body);
    expect(koito).toMatchObject({ version: '1', listens: [{ listened_at: '2024-01-02T03:04:05.000Z' }] });
    expect(koito.listens[0].track.aliases[0].alias).toBe(track.title);
    const importedKoito = await app.inject({ method: 'POST', url: '/api/history/import', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/vnd.koito+json' }, payload: koitoExport.rawPayload });
    expect(importedKoito.statusCode).toBe(200);
    expect(importedKoito.json()).toMatchObject({ imported: 0, duplicates: 2, unmatched: 0 });
    db.prepare('INSERT INTO play_events (user_id, track_id, at, ms_played, end_ms, reason) VALUES (?, ?, ?, 1, 1, ?)').run(userId, ids[0], at, 'ended');
    const reset = await send('DELETE', '/api/history');
    expect(reset.json()).toMatchObject({ ok: true, plays: 1, unmatched: 1, events: 1 });
    expect((await get('/api/history?limit=10')).json().items).toEqual([]);
  });
  it('builds Top Songs per year from plays, in local time', async () => {
    const at = (s: string) => Date.parse(s);
    for (const [i, s] of [[1, '2019-03-01T10:00Z'], [1, '2019-04-01T10:00Z'], [3, '2019-05-01T10:00Z'], [1, '2020-01-01T03:00Z']] as const)
      await send('POST', '/api/plays', { trackId: ids[i], at: at(s), client: 'spotify' });
    // 03:00 UTC on Jan 1 2020 is still 2019 at UTC-7 (tzo 420).
    expect((await get('/api/top-songs/2019?tzo=420')).json().items.map((t: any) => t.id)).toEqual([ids[1], ids[3]]);
    expect((await get('/api/top-songs/2019')).json().items.map((t: any) => t.id)).toEqual([ids[1], ids[3]]);
    expect((await get('/api/top-songs/2020')).json().items.map((t: any) => t.id)).toEqual([ids[1]]);
    expect((await get('/api/top-songs')).json().years).toEqual([]); // under 10 songs a year: no playlist
    expect((await get('/api/top-songs/abc')).statusCode).toBe(400);
  });
  it('patches prefs', async () => {
    await send('PATCH', '/api/prefs', { quality: 'aac-160' }); await send('PATCH', '/api/prefs', { theme: 'dark' });
    expect((await get('/api/prefs')).json()).toEqual({ preserveLossy: false, quality: 'aac-160', phoneQuality: 'lossless-320', theme: 'dark' });
  });
  it('admin status and scan trigger', async () => {
    const s = (await send('POST', '/api/admin/scan')).json(); expect(s.started).toBe(true);
    await new Promise((r) => setTimeout(r, 800));
    const st = (await get('/api/admin/status')).json(); expect(st.missingLyrics).toBe(8); expect(st.users).toBe(1);
    expect(st.artistProviders.bandsintown).toMatchObject({ enabled: false, configured: false, permissionAcknowledged: false });
    expect(st.artistProviders.bandsintown.requirement).toContain('approval from Bandsintown');
    expect(st.artistProviders.profileStats).toMatchObject({ matched: 0 });
    expect(st.artistProviders.eventStats).toMatchObject({ cached: 0 });
    expect(JSON.stringify(st.artistProviders)).not.toMatch(/apiKey|appId|latitude|longitude|city/i);
  });
  it('keeps tour settings private and restricts match/cache administration', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/me/tours/settings' })).statusCode).toBe(401);
    await send('PUT', '/api/me/tours/settings', { city: 'Private City', countryCode: 'DE' });
    expect((await get('/api/me/tours/settings')).json()).toMatchObject({ city: 'Private City', countryCode: 'DE' });
    const artist = (await get('/api/artists')).json().items[0];
    expect((await send('PUT', `/api/admin/artists/${artist.id}/match`, { provider: 'musicbrainz', externalId: 'invalid' })).statusCode).toBe(400);
    const mbid = 'a0e9f4d0-1234-4123-8123-a123456789ab';
    expect((await send('PUT', `/api/admin/artists/${artist.id}/match`, { provider: 'musicbrainz', externalId: mbid })).json()).toMatchObject({ linked: true, matchStatus: 'manual' });
    expect((await send('PUT', `/api/admin/artists/${artist.id}/match`, { provider: 'musicbrainz', externalId: null })).json()).toMatchObject({ linked: false });
    expect((await app.inject({ method: 'GET', url: '/api/admin/artists/unmatched' })).statusCode).toBe(401);
    expect((await send('GET', '/api/admin/artists/unmatched?q=%25_%5C&limit=1000')).json().items).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/api/admin/artist-tours/cache/clear' })).statusCode).toBe(401);
    expect((await send('POST', '/api/admin/artist-tours/cache/clear', { artistId: 'invalid' })).statusCode).toBe(400);
  });
});

describe('session socket', () => {
  let port = 0;
  const hello = async (instance?: string, clientId = 'c_sharedtabid') => {
    if (!port) { await app.listen({ host: '127.0.0.1', port: 0 }); port = (app.server.address() as any).port; }
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    await new Promise((r) => ws.on('open', r));
    const got = new Promise<any>((resolve) => ws.on('message', (d: any) => { const m = JSON.parse(String(d)); if (m.type === 'hello-ok') resolve(m); }));
    let closed = false; ws.on('close', () => { closed = true; });
    ws.send(JSON.stringify({ type: 'hello', token: tok, clientId, instance, kind: 'web' }));
    return { ws, ok: await got, closed: () => closed };
  };
  it('two tabs sharing a stored id both stay connected, each with its own id', async () => {
    const a = await hello('i_tab_a');
    const b = await hello('i_tab_b');
    await new Promise((r) => setTimeout(r, 100));
    expect(a.ok.clientId).toBe('c_sharedtabid');
    expect(b.ok.clientId).not.toBe('c_sharedtabid');
    expect(a.closed()).toBe(false);
    // the same page reconnecting still replaces its own old socket
    const a2 = await hello('i_tab_a');
    await new Promise((r) => setTimeout(r, 100));
    expect(a2.ok.clientId).toBe('c_sharedtabid'); expect(a.closed()).toBe(true);
    for (const x of [b, a2]) x.ws.terminate();
  });
  it('two tabs of the old page code (no instance id) stop replacing each other too', async () => {
    const a = await hello(undefined, 'c_oldtabs');
    const b = await hello(undefined, 'c_oldtabs');
    await new Promise((r) => setTimeout(r, 100));
    expect(a.ok.clientId).toBe('c_oldtabs'); expect(b.ok.clientId).not.toBe('c_oldtabs');
    expect(a.closed()).toBe(false); expect(b.closed()).toBe(false);
    for (const x of [a, b]) x.ws.terminate();
  });
});
