import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { openDb } from './db.js';
import { registerLastFm } from './lastfm.js';
import { registerScrobbling } from './explore.js';

it('authorizes one account and sends eligible plays independently to Last.fm and ListenBrainz', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-lastfm-'));
  const db = openDb(data);
  const app = Fastify();
  const trackId = 'a'.repeat(32);
  const calls: { url: string; fields: URLSearchParams }[] = [];
  let approved = false;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('listenbrainz.org')) {
      calls.push({ url, fields: new URLSearchParams() });
      return Response.json({ status: 'ok' });
    }
    const fields = init?.body instanceof URLSearchParams ? init.body : new URL(url).searchParams;
    calls.push({ url, fields });
    switch (fields.get('method')) {
      case 'auth.getToken': return Response.json({ token: 'request-token' });
      case 'auth.getSession': return Response.json(approved
        ? { session: { name: 'lastfm-user', key: 'private-key' } } : { error: 14 });
      case 'track.scrobble': return Response.json({ scrobbles: { '@attr': { accepted: 1 } } });
      default: throw new Error('Unexpected mocked request');
    }
  };
  vi.stubEnv('LASTFM_API_KEY', 'app-key');
  vi.stubEnv('LASTFM_API_SECRET', 'app-secret');
  try {
    db.prepare(`INSERT INTO users (id, name, pass_hash, role, created) VALUES
      ('one', 'one', 'x', 'user', 0), ('two', 'two', 'x', 'user', 0)`).run();
    db.prepare('INSERT INTO prefs (user_id, json, updated) VALUES (?, ?, 0)')
      .run('one', JSON.stringify({ listenbrainz: { user: 'lb', token: 'lb-token' } }));
    db.prepare("INSERT INTO albums (id, name, artist, dir, added_at, sort_name) VALUES ('album', 'Album', 'Artist', 'dir', 0, 'Album')").run();
    db.prepare(`INSERT INTO tracks (id, path, mtime, size, title, artist, artists, artist_ids,
      album_id, album, album_artist, duration_ms, added_at)
      VALUES (?, '/track.flac', 0, 0, 'Song', 'Artist', '[]', '[]', 'album', 'Album', 'Artist', 120000, 0)`).run(trackId);
    app.decorate('requireUser', async (req: any) => { req.user = { id: req.headers['x-test-user'] || 'one' }; });
    app.decorate('sessionOf', () => ({ trackId, playing: true }));
    registerScrobbling(app, db, { fetcher });

    const start = await app.inject({ method: 'POST', url: '/api/lastfm/start' });
    expect(new URL(start.json().url).searchParams.get('token')).toBe('request-token');
    expect((await app.inject({ method: 'POST', url: '/api/lastfm/finish' })).statusCode).toBe(409);
    approved = true;
    const finish = await app.inject({ method: 'POST', url: '/api/lastfm/finish' });
    expect(finish.json()).toEqual({ enabled: true, username: 'lastfm-user' });
    const other = await app.inject({ url: '/api/lastfm', headers: { 'x-test-user': 'two' } });
    expect(other.json()).toEqual({ enabled: true, username: null });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const at = 1770000000000;
    const startPlay = app.getDecorator<(uid: string, id: string, at: number) => void>('scrobbleStart');
    startPlay('one', trackId, at);
    startPlay('one', trackId, at);
    await vi.advanceTimersByTimeAsync(59999);
    expect(calls.filter(({ fields }) => fields.has('sk'))).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const sent = calls.filter(({ fields }) => fields.get('method') === 'track.scrobble');
    expect(sent).toHaveLength(1);
    expect(sent[0].fields.get('timestamp')).toBe('1770000000');
    expect(sent[0].fields.get('sk')).toBe('private-key');
    const signature = createHash('md5').update(
      'albumAlbumapi_keyapp-keyartistArtistduration120methodtrack.scrobbleskprivate-keytimestamp1770000000trackSongapp-secret',
    ).digest('hex');
    expect(sent[0].fields.get('api_sig')).toBe(signature);
    expect(calls.filter(({ url }) => url.includes('listenbrainz.org'))).toHaveLength(1);
    vi.useRealTimers();
    expect((await app.inject({ method: 'DELETE', url: '/api/lastfm' })).json().username).toBeNull();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await app.close();
    db.close();
    fs.rmSync(data, { force: true, recursive: true });
  }
});

it('retries transient Last.fm scrobble failures', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-lastfm-retry-'));
  const db = openDb(data);
  const app = Fastify();
  let attempts = 0;
  const fetcher: typeof fetch = async (_input, init) => {
    attempts++;
    if (attempts < 3) return Response.json({ error: 11 });
    const fields = init?.body instanceof URLSearchParams ? init.body : new URL(String(_input)).searchParams;
    expect(fields.get('method')).toBe('track.scrobble');
    return Response.json({ scrobbles: { '@attr': { accepted: 1 } } });
  };
  try {
    db.prepare(`INSERT INTO users (id, name, pass_hash, role, created) VALUES ('one', 'one', 'x', 'user', 0)`).run();
    db.prepare(`INSERT INTO lastfm_sessions (user_id, username, session_key, api_key) VALUES ('one', 'one', 'key', 'app-key')`).run();
    const lastFm = registerLastFm(app, db, fetcher, { key: 'app-key', secret: 'app-secret' });
    await lastFm.scrobble('one', { session_key: 'key' }, {
      durationMs: 120000, artist: 'Artist', title: 'Song', album: 'Album',
    }, 1770000000000);
    expect(attempts).toBe(3);
  } finally {
    await app.close();
    db.close();
  }
});
