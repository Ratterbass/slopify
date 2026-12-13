import crypto from 'node:crypto';
import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DB } from './db.js';
import { config } from './config.js';
import { tracksByIds } from './library.js';

type Source = { size: number; file: string; name: string };

const idPattern = /^[0-9a-f]{32}$/;
const manifestEtag = (value: string) => `"${crypto.createHash('sha256').update(value).digest('hex')}"`;

/** Native offline download contracts. Audio is streamed on the authorized request
 * so background URLSession transfers do not depend on forwarding auth through redirects. */
export function registerNativeOffline(
  app: FastifyInstance,
  db: DB,
  srcOf: (id: string) => Promise<Source | undefined>,
  serveDownload: (req: FastifyRequest, reply: FastifyReply, id: string, quality: string, norm: string) => Promise<unknown>,
) {
  // Bulk transfers make two requests per track (manifest-gated redirect + file
  // transfer). The app-wide per-IP limiter is shared behind reverse proxies and
  // can reject ordinary albums; the authenticated endpoint and bounded transcode
  // slots remain the abuse controls for this route.
  const auth = { preHandler: (app as any).requireUser };
  const downloadAuth = { ...auth, config: { rateLimit: false } };
  const userPrefs = (uid: string) => JSON.parse((db.prepare('SELECT json FROM prefs WHERE user_id = ?').get(uid) as any)?.json ?? '{}');
  const enabled = (uid: string) => config.offlineDownloadsEnabled && userPrefs(uid).offlineDownloadsEnabled !== false;
  const rawById = db.prepare(`SELECT t.id, t.path, t.mtime, t.size, t.title, t.artist, t.album, t.album_artist,
      t.track_no, t.disc_no, t.year, t.genres, t.duration_ms, t.codec, t.bitrate, t.sample_rate, t.bit_depth,
      t.artists, t.artist_ids, t.album_id, a.cover_hash,
      (SELECT fetched_at FROM lyrics WHERE track_id=t.id) AS lyrics_version
    FROM tracks t JOIN albums a ON a.id=t.album_id WHERE t.id=?`);

  const trackManifest = async (id: string, trackOverride?: any) => {
    const r = rawById.get(id) as any;
    if (!r) return null;
    const source = await srcOf(id);
    if (!source) return null;
    let mtime = Number(r.mtime) || 0, size = Number(r.size) || source.size;
    try { const st = fs.statSync(source.file); mtime = st.mtimeMs; size = st.size; } catch { /* use scanner snapshot */ }
    const row = trackOverride ?? tracksByIds(db, [id])[0];
    if (!row) return null;
    const version = manifestEtag(`${id}|${mtime}|${size}|${r.title}|${r.artist}|${r.album}|${r.lyrics_version || 0}|${r.cover_hash || ''}`);
    return {
      ...row,
      version,
      updatedAt: mtime,
      fileSize: size,
      etag: version,
      downloadUrl: `/api/offline/tracks/${id}/download`,
      artworkId: r.cover_hash ?? null,
      lyrics: r.lyrics_version ? { available: true, version: Number(r.lyrics_version) } : { available: false, version: null },
    };
  };

  app.get('/api/offline/status', auth, async (req) => ({
    ok: true,
    serverTime: Date.now(),
    tokenValid: true,
    downloadsEnabled: enabled(req.user!.id),
    maxDownloadBytes: config.offlineMaxDownloadBytes,
    allowedQualities: config.offlineDownloadQualities,
  }));

  app.get('/api/offline/manifest/tracks/:id', auth, async (req, reply) => {
    const id = String((req.params as any).id);
    if (!idPattern.test(id)) return reply.code(404).send({ error: 'no such track' });
    const item = await trackManifest(id);
    if (!item) return reply.code(404).send({ error: 'no such track' });
    reply.header('ETag', item.etag).header('Cache-Control', 'private, no-cache');
    if (req.headers['if-none-match'] === item.etag) return reply.code(304).send();
    return { item };
  });

  app.get('/api/offline/manifest/collections/:kind/:id', auth, async (req, reply) => {
    const kind = String((req.params as any).kind), id = String((req.params as any).id);
    if (!idPattern.test(id) || !['album', 'playlist'].includes(kind)) return reply.code(404).send({ error: 'no such collection' });
    let name = '', updatedAt = 0, cover: string | null = null, ids: string[] = [];
    if (kind === 'album') {
      const album = db.prepare('SELECT name, cover_hash, added_at FROM albums WHERE id=?').get(id) as any;
      if (!album) return reply.code(404).send({ error: 'no such collection' });
      name = album.name; cover = album.cover_hash ?? null; updatedAt = Number(album.added_at) || 0;
      ids = (db.prepare('SELECT id FROM tracks WHERE album_id=? ORDER BY disc_no, track_no, title, id').all(id) as any[]).map((x) => x.id);
    } else {
      const playlist = db.prepare('SELECT name, updated, cover_hash FROM playlists WHERE id=? AND user_id=?').get(id, req.user!.id) as any;
      if (!playlist) return reply.code(404).send({ error: 'no such collection' });
      name = playlist.name; cover = playlist.cover_hash ?? null; updatedAt = Number(playlist.updated) || 0;
      ids = (db.prepare('SELECT track_id AS id FROM playlist_tracks WHERE playlist_id=? ORDER BY pos').all(id) as any[]).map((x) => x.id);
    }
    if (ids.length > 20000) return reply.code(413).send({ error: 'collection is too large' });
    const libraryRows = new Map(tracksByIds(db, ids).map((track) => [track.id, track]));
    const items: any[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const part = await Promise.all(ids.slice(i, i + 100).map((trackId) => trackManifest(trackId, libraryRows.get(trackId))));
      items.push(...part.filter(Boolean));
    }
    const collectionHash = crypto.createHash('sha256').update(`${kind}|${id}|${updatedAt}|`);
    for (const item of items) collectionHash.update(`${item.id}:${item.version}|`);
    const version = `"${collectionHash.digest('hex')}"`;
    reply.header('ETag', version).header('Cache-Control', 'private, no-cache');
    if (req.headers['if-none-match'] === version) return reply.code(304).send();
    return { collection: { id, kind, name, cover, updatedAt, version, trackCount: ids.length }, items };
  });

  app.get('/api/offline/tracks/:id/download', downloadAuth, async (req, reply) => {
    const id = String((req.params as any).id), q = req.query as any;
    if (!idPattern.test(id)) return reply.code(404).send({ error: 'no such track' });
    if (!enabled(req.user!.id)) return reply.code(403).send({ error: 'downloads disabled' });
    const quality = String(q.quality || 'original');
    const prefs = userPrefs(req.user!.id);
    const allowed = config.offlineDownloadQualities.filter((x) => !Array.isArray(prefs.offlineAllowedQualities) || prefs.offlineAllowedQualities.includes(x));
    if (!allowed.includes(quality)) return reply.code(403).send({ error: 'download quality not allowed' });
    const item = await trackManifest(id);
    if (!item) return reply.code(404).send({ error: 'no such track' });
    const cap = Math.min(config.offlineMaxDownloadBytes || Number.MAX_SAFE_INTEGER,
      Number.isFinite(Number(prefs.offlineMaxDownloadBytes)) && Number(prefs.offlineMaxDownloadBytes) > 0 ? Number(prefs.offlineMaxDownloadBytes) : Number.MAX_SAFE_INTEGER);
    if (item.fileSize > cap) return reply.code(413).send({ error: 'download exceeds configured size limit' });
    // Stream from this authenticated request. Redirecting to another auth-gated
    // endpoint loses Authorization on some URLSession/background and proxy paths.
    reply.header('Cache-Control', 'no-store');
    return serveDownload(req, reply, id, quality, String(q.norm || ''));
  });

  const Event = z.object({
    clientEventId: z.string().uuid(), trackId: z.string().regex(idPattern), contextId: z.string().max(64).nullable().optional(),
    startedAt: z.number().int().positive(), listenedMs: z.number().int().min(0).max(24 * 60 * 60 * 1000),
    durationMs: z.number().int().positive().max(24 * 60 * 60 * 1000).nullable(), endMs: z.number().int().min(0).max(24 * 60 * 60 * 1000),
    completed: z.boolean(), source: z.enum(['online', 'offline']),
    metadata: z.object({ title: z.string().max(500), artist: z.string().max(500), album: z.string().max(500).optional() }).optional(),
  });
  app.post('/api/offline/play-events/v1', auth, async (req, reply) => {
    const parsed = z.object({ events: z.array(Event).min(1).max(100), clientTimeOffsetMs: z.number().int().min(-86400000).max(86400000).optional() }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid play event batch' });
    const uid = req.user!.id;
    const user = db.prepare('SELECT created FROM users WHERE id=?').get(uid) as any;
    const known = db.prepare('SELECT t.duration_ms, t.title, t.artist, t.album FROM tracks t WHERE t.id=?');
    const hasEvent = db.prepare('SELECT id FROM play_events WHERE user_id=? AND client_event_id=?');
    const insertPlay = db.prepare('INSERT OR IGNORE INTO plays(user_id,track_id,at,client,src) VALUES(?,?,?,?,?)');
    const insertEvent = db.prepare(`INSERT OR IGNORE INTO play_events
      (user_id,track_id,at,ms_played,end_ms,duration_ms,reason,shuffle,client,client_event_id,received_at,scrobble_eligible,context_id,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const results: any[] = [];
    const acceptedScrobbles: { trackId: string; at: number }[] = [];
    // The client sends (client clock - server clock), measured on first contact.
    // Apply it to imported plays so timezone changes never affect stored epochs.
    const clockOffset = parsed.data.clientTimeOffsetMs ?? 0;
    for (const e of parsed.data.events) {
      const at = e.startedAt - clockOffset;
      if (at < Number(user?.created || 0)) { results.push({ clientEventId: e.clientEventId, status: 'rejected', reason: 'before_account_created' }); continue; }
      if (at > Date.now() + 5 * 60_000) { results.push({ clientEventId: e.clientEventId, status: 'rejected', reason: 'future_timestamp' }); continue; }
      if (hasEvent.get(uid, e.clientEventId)) { results.push({ clientEventId: e.clientEventId, status: 'duplicate' }); continue; }
      const t = known.get(e.trackId) as any;
      const duration = Number(t?.duration_ms) > 0 ? Number(t.duration_ms) : e.durationMs;
      if (duration && e.listenedMs > duration + 5 * 60_000) { results.push({ clientEventId: e.clientEventId, status: 'rejected', reason: 'listened_time_exceeds_duration' }); continue; }
      const eligible = !!t && !!duration && duration > 30000 && e.listenedMs >= Math.min(duration / 2, 240000);
      const reason = e.completed || (!!duration && e.endMs >= duration - 10000) ? 'ended' : 'skipped';
      const metadata = t ? null : JSON.stringify(e.metadata ?? { title: 'Unknown track', artist: 'Unknown artist' });
      insertPlay.run(uid, e.trackId, at, 'mobile', e.source === 'offline' ? 'offline' : 'mobile');
      const inserted = insertEvent.run(uid, e.trackId, at, e.listenedMs, e.endMs, duration, reason, null, 'mobile', e.clientEventId, Date.now(), eligible ? 1 : 0, e.contextId ?? null, metadata);
      if (!inserted.changes) { results.push({ clientEventId: e.clientEventId, status: 'duplicate' }); continue; }
      results.push({ clientEventId: e.clientEventId, status: 'accepted', scrobbleEligible: eligible });
      if (eligible) acceptedScrobbles.push({ trackId: e.trackId, at });
    }
    for (const e of acceptedScrobbles) (app as any).scrobbleHistorical?.(uid, e.trackId, e.at);
    return { serverTime: Date.now(), results };
  });
}
