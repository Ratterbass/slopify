import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from './app.js';
import { scanLibrary } from './scanner.js';

const MUSIC = path.resolve(process.env.MUSIC_DIR || path.join(process.cwd(), '..', 'fixtures', 'music'));
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-native-offline-'));
let app: Awaited<ReturnType<typeof buildServer>>;
let token = '';
let userCreatedAt = 0;
const request = (method: string, url: string, payload?: unknown): Promise<any> => (app as any).inject({
  method, url, payload, headers: { authorization: `Bearer ${token}` },
});

beforeAll(async () => {
  app = await buildServer({ dataDir: DATA, musicDir: MUSIC });
  await scanLibrary((app as any).db, { musicDir: MUSIC, dataDir: DATA });
  token = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'admin' } })).json().token;
  await app.inject({ method: 'POST', url: '/api/auth/password', payload: { password: 'offline test password' }, headers: { authorization: `Bearer ${token}` } });
  userCreatedAt = Number((app as any).db.prepare('SELECT created FROM users WHERE name=?').get('admin').created);
}, 120000);

afterAll(async () => { if (app) await app.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

describe('native offline API', () => {
  it('requires authentication and returns a small reachability/status contract', async () => {
    expect((await app.inject({ url: '/api/offline/status' })).statusCode).toBe(401);
    const r = await request('GET', '/api/offline/status');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, tokenValid: true, downloadsEnabled: true });
  });

  it('returns a stable track manifest and collection-ordered manifest', async () => {
    const album = (await request('GET', '/api/albums?limit=1')).json().items[0];
    const trackId = (await request('GET', `/api/albums/${album.id}`)).json().tracks[0].id;
    const one = await request('GET', `/api/offline/manifest/tracks/${trackId}`);
    expect(one.statusCode).toBe(200);
    expect(one.headers.etag).toBe(one.json().item.etag);
    expect(one.json().item).toMatchObject({ id: trackId, durationMs: expect.any(Number), fileSize: expect.any(Number), version: expect.any(String), lyrics: expect.any(Object) });
    expect((await (app as any).inject({ url: `/api/offline/manifest/tracks/${trackId}`, headers: { authorization: `Bearer ${token}`, 'if-none-match': one.headers.etag } })).statusCode).toBe(304);
    const collection = await request('GET', `/api/offline/manifest/collections/album/${album.id}`);
    expect(collection.statusCode).toBe(200);
    expect(collection.json().collection.version).toBeTruthy();
    expect(collection.json().items[0].id).toBe(trackId);
    expect((await app.inject({ url: `/api/offline/manifest/tracks/${trackId}` })).statusCode).toBe(401);
  });

  it('streams approved quality downloads directly and preserves range support', async () => {
    const album = (await request('GET', '/api/albums?limit=1')).json().items[0];
    const trackId = (await request('GET', `/api/albums/${album.id}`)).json().tracks[0].id;
    const url = `/api/offline/tracks/${trackId}/download?quality=original`;
    const r = await request('GET', url);
    expect(r.statusCode).toBe(200);
    expect(r.headers.location).toBeUndefined();
    const file = r;
    expect(file.statusCode).toBe(200);
    expect(file.headers.etag).toMatch(/^"/);
    const partial = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}`, range: 'bytes=0-63' } });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers['content-length']).toBe('64');
    expect(partial.headers['accept-ranges']).toBe('bytes');
    expect(partial.headers['content-range']).toMatch(/^bytes 0-63\//);
    expect(file.headers['content-disposition']).toContain('attachment; filename=');
    expect((await request('GET', `/api/offline/tracks/${trackId}/download?quality=bad`)).statusCode).toBe(403);
  });

  it('encodes non-ASCII and strips control characters from download filenames', async () => {
    const album = (await request('GET', '/api/albums?limit=1')).json().items[0];
    const trackId = (await request('GET', `/api/albums/${album.id}`)).json().tracks[0].id;
    const db = (app as any).db;
    const previous = db.prepare('SELECT title, artist FROM tracks WHERE id=?').get(trackId);
    try {
      db.prepare('UPDATE tracks SET title=?, artist=? WHERE id=?').run('Song\u0001\nTitle 🎵', 'Artist 世界', trackId);
      const response = await request('GET', `/api/offline/tracks/${trackId}/download?quality=original`);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-disposition']).toContain("filename*=UTF-8''");
      expect(response.headers['content-disposition']).toContain('%F0%9F%8E%B5');
      const hasControlCharacters = Array.from(String(response.headers['content-disposition'] || ''), (character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
      }).some(Boolean);
      expect(hasControlCharacters).toBe(false);
    } finally {
      db.prepare('UPDATE tracks SET title=?, artist=? WHERE id=?').run(previous.title, previous.artist, trackId);
    }
  });

  it('applies per-user download enablement, quality allowlists, and per-track size limits', async () => {
    const album = (await request('GET', '/api/albums?limit=1')).json().items[0];
    const trackId = (await request('GET', `/api/albums/${album.id}`)).json().tracks[0].id;
    const userId = (app as any).db.prepare('SELECT id FROM users WHERE name=?').get('admin').id;
    const prefs = (extra: object) => (app as any).db.prepare('INSERT INTO prefs(user_id,json,updated) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET json=excluded.json,updated=excluded.updated')
      .run(userId, JSON.stringify(extra), Date.now());
    try {
      prefs({ offlineDownloadsEnabled: false });
      expect((await request('GET', `/api/offline/tracks/${trackId}/download`)).statusCode).toBe(403);
      prefs({ offlineAllowedQualities: ['aac-160'] });
      expect((await request('GET', `/api/offline/tracks/${trackId}/download?quality=original`)).statusCode).toBe(403);
      prefs({ offlineMaxDownloadBytes: 1 });
      expect((await request('GET', `/api/offline/tracks/${trackId}/download?quality=original`)).statusCode).toBe(413);
    } finally {
      prefs({});
    }
  });

  it('stores backdated play events once and computes scrobble eligibility on the server', async () => {
    const album = (await request('GET', '/api/albums?limit=1')).json().items[0];
    const track = (await request('GET', `/api/albums/${album.id}`)).json().tracks[0];
    const event = {
      clientEventId: 'aa5db276-d5c2-48e8-a3a6-c56d7e5dfc72', trackId: track.id, contextId: album.id,
      startedAt: Math.max(Date.now() - 1000, userCreatedAt + 1), listenedMs: Math.min(240000, Math.floor(track.durationMs / 2)),
      durationMs: track.durationMs, endMs: Math.min(track.durationMs, 240000), completed: true, source: 'offline',
    };
    const first = await request('POST', '/api/offline/play-events/v1', { events: [event] });
    expect(first.statusCode).toBe(200);
    expect(first.json().results[0].status).toBe('accepted');
    const again = await request('POST', '/api/offline/play-events/v1', { events: [event] });
    expect(again.json().results).toEqual([{ clientEventId: event.clientEventId, status: 'duplicate' }]);
    const saved = (app as any).db.prepare('SELECT at, received_at, client_event_id, scrobble_eligible FROM play_events WHERE client_event_id=?').get(event.clientEventId);
    expect(saved).toMatchObject({ at: event.startedAt, client_event_id: event.clientEventId, scrobble_eligible: track.durationMs > 30000 ? 1 : 0 });
    expect(saved.received_at).toBeGreaterThan(event.startedAt);
  });

  it('rejects malformed and impossible play event values', async () => {
    const album = (await request('GET', '/api/albums?limit=1')).json().items[0];
    const track = (await request('GET', `/api/albums/${album.id}`)).json().tracks[0];
    const base = {
      clientEventId: 'aa5db276-d5c2-48e8-a3a6-c56d7e5dfc73', trackId: track.id,
      startedAt: Math.max(Date.now() - 1000, userCreatedAt + 1), listenedMs: 8000, durationMs: track.durationMs,
      endMs: 8000, completed: false, source: 'offline',
    };
    const malformed = await request('POST', '/api/offline/play-events/v1', {
      events: [{ ...base, clientEventId: 'not-a-uuid' }],
    });
    expect(malformed.statusCode).toBe(400);
    const impossible = await request('POST', '/api/offline/play-events/v1', {
      events: [{ ...base, listenedMs: track.durationMs + 300001 }],
    });
    expect(impossible.json().results).toEqual([{ clientEventId: base.clientEventId, status: 'rejected', reason: 'listened_time_exceeds_duration' }]);
  });
});
