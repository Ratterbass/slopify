// Per-user state: likes, playlists, plays, prefs, and the Home feed built
// from the play log (recently played albums, most played tracks, newest
// albums). Every write is one statement; every read is one query + a batch
// of rows.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { libraryVersion, type DB } from './db.js';
import { playlistId } from './ids.js';
import { tracksByIds } from './library.js';
import { shuffleSize } from './libraryShuffle.js';
import { storeArtwork } from './artwork.js';
import { playlistCover } from './mosaic.js';
import { playSrc, recentSrcs } from './playsrc.js';
import fs from 'node:fs';
import path from 'node:path';
import { resolveShareDefaults } from './shareService.js';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { Zip, ZipPassThrough, Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';
import { KoitoHistoryJsonReader } from './koitoHistoryJson.js';
import { historyMatchKey, normalizeHistoryName } from './historyMatch.js';

export function registerSocial(app: FastifyInstance, db: DB, dataDir: string, cacheDir: string = dataDir) {
  const auth = { preHandler: (app as any).requireUser };
  const uid = (req: any) => req.user.id as string;
  let cachedLibraryMatches: { version: string; tracks: Map<string, string> } | null = null;
  const libraryMatches = (version: string) => {
    if (cachedLibraryMatches?.version === version) return cachedLibraryMatches.tracks;
    const tracks = new Map<string, string>();
    for (const t of db.prepare('SELECT id, title, artist FROM tracks').iterate() as Iterable<any>) tracks.set(historyMatchKey(t.title, t.artist), t.id);
    cachedLibraryMatches = { version, tracks };
    return tracks;
  };
  const reconcileUnmatched = (user: string) => {
    const version = libraryVersion(db);
    let state = db.prepare('SELECT library_version, cursor_at, cursor_key, complete FROM history_reconcile WHERE user_id = ?').get(user) as any;
    if (state?.library_version === version && state.complete) return;
    if (state?.library_version !== version) {
      db.prepare(`INSERT INTO history_reconcile (user_id, library_version, cursor_at, cursor_key, complete) VALUES (?, ?, -1, '', 0)
        ON CONFLICT(user_id) DO UPDATE SET library_version=excluded.library_version, cursor_at=-1, cursor_key='', complete=0`).run(user, version);
      state = { library_version: version, cursor_at: -1, cursor_key: '', complete: 0 };
    }
    const rows = db.prepare(`SELECT at, dedupe_key, title, artist, client FROM unmatched_plays WHERE user_id = ?
      AND (at > ? OR (at = ? AND dedupe_key > ?)) ORDER BY at, dedupe_key LIMIT 500`).all(user, state.cursor_at, state.cursor_at, state.cursor_key) as any[];
    const tracks = libraryMatches(version);
    const remove = db.prepare('DELETE FROM unmatched_plays WHERE user_id = ? AND at = ? AND dedupe_key = ?');
    const add = db.prepare('INSERT OR IGNORE INTO plays (user_id, track_id, at, client) VALUES (?, ?, ?, ?)');
    db.transaction(() => {
      for (const row of rows) {
        const trackId = tracks.get(historyMatchKey(row.title, row.artist));
        if (trackId) { remove.run(user, row.at, row.dedupe_key); add.run(user, trackId, row.at, row.client); }
      }
      const last = rows[rows.length - 1];
      const cursorAt = last?.at ?? state.cursor_at, cursorKey = last?.dedupe_key ?? state.cursor_key;
      const complete = rows.length < 500 ? 1 : 0;
      db.prepare(`INSERT INTO history_reconcile (user_id, library_version, cursor_at, cursor_key, complete) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET library_version=excluded.library_version, cursor_at=excluded.cursor_at, cursor_key=excluded.cursor_key, complete=excluded.complete`)
        .run(user, version, cursorAt, cursorKey, complete);
    })();
  };

  // ListenBrainz listens exports are JSONL: one listen per line. Keep both
  // directions streaming so multi-hundred-MB imports never become a Buffer or
  // a giant JS array. Koito accepts this ListenBrainz listen representation.
  app.addContentTypeParser(['application/x-ndjson', 'application/zip', 'application/vnd.koito+json'], (_req, payload, done) => done(null, payload));
  app.get('/api/history/export', auth, async (req, reply) => {
    const user = uid(req);
    reconcileUnmatched(user);
    const artistMbids = new Map((db.prepare('SELECT id, mbid FROM artists WHERE mbid IS NOT NULL').all() as any[]).map((a) => [a.id, a.mbid]));
    const rows = db.prepare(`SELECT p.track_id, p.at, p.client, t.title, t.artist, t.album, t.mbid,
        t.release_mbid, t.artist_ids, NULL AS artist_mbids_json
      FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.user_id = ?
      UNION ALL
      SELECT NULL AS track_id, at, client, title, artist, album, recording_mbid AS mbid,
        release_mbid, '[]' AS artist_ids, artist_mbids_json
      FROM unmatched_plays WHERE user_id = ? ORDER BY at`).iterate(user, user) as Iterable<any>;
    async function* listens() {
      for (const row of rows) {
        const artistIds = JSON.parse(row.artist_ids || '[]') as string[];
        const artists = row.artist_mbids_json ? JSON.parse(row.artist_mbids_json) : artistIds.map((id) => artistMbids.get(id)).filter(Boolean);
        const listen = {
          listened_at: Math.floor(row.at / 1000),
          track_metadata: {
            artist_name: row.artist,
            track_name: row.title,
            release_name: row.album,
            additional_info: {
              ...(row.mbid ? { recording_mbid: row.mbid } : {}),
              ...(row.release_mbid ? { release_mbid: row.release_mbid } : {}),
              ...(artists.length ? { artist_mbids: artists } : {}),
              ...(row.client ? { submission_client: row.client } : {}),
            },
          },
        };
        yield `${JSON.stringify(listen)}\n`;
      }
    }
    reply.header('Cache-Control', 'no-store').header('Content-Disposition', 'attachment; filename="slopify-listens.jsonl"').type('application/x-ndjson');
    return reply.send(Readable.from(listens()));
  });
  app.get('/api/history/export/listenbrainz.zip', auth, async (req, reply) => {
    const user = uid(req);
    reconcileUnmatched(user);
    const artistMbids = new Map((db.prepare('SELECT id, mbid FROM artists WHERE mbid IS NOT NULL').all() as any[]).map((a) => [a.id, a.mbid]));
    const rows = db.prepare(`SELECT p.track_id, p.at, p.client, t.title, t.artist, t.album, t.mbid,
        t.release_mbid, t.artist_ids, NULL AS artist_mbids_json
      FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.user_id = ?
      UNION ALL
      SELECT NULL AS track_id, at, client, title, artist, album, recording_mbid AS mbid,
        release_mbid, '[]' AS artist_ids, artist_mbids_json
      FROM unmatched_plays WHERE user_id = ? ORDER BY at`).iterate(user, user) as Iterable<any>;
    async function* archive() {
      const chunks: Uint8Array[] = [];
      let failed: Error | null = null;
      const zip = new Zip((error, chunk) => { if (error) failed = error; else chunks.push(chunk); });
      const drain = function* () { while (chunks.length) yield chunks.shift()!; };
      let entry: ZipPassThrough | null = null, current = '';
      try {
        for (const row of rows) {
          const date = new Date(row.at);
          const folder = `listens/${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, '0')}.jsonl`;
          if (folder !== current) {
            if (entry) { entry.push(new Uint8Array(0), true); yield* drain(); }
            entry = new ZipPassThrough(folder); zip.add(entry); current = folder;
          }
          const artistIds = JSON.parse(row.artist_ids || '[]') as string[];
          const artists = row.artist_mbids_json ? JSON.parse(row.artist_mbids_json) : artistIds.map((id) => artistMbids.get(id)).filter(Boolean);
          const listen = { listened_at: Math.floor(row.at / 1000), track_metadata: { artist_name: row.artist, track_name: row.title, release_name: row.album, additional_info: {
            ...(row.mbid ? { recording_mbid: row.mbid } : {}), ...(row.release_mbid ? { release_mbid: row.release_mbid } : {}),
            ...(artists.length ? { artist_mbids: artists } : {}), ...(row.client ? { submission_client: row.client } : {}),
          } } };
          entry!.push(new TextEncoder().encode(`${JSON.stringify(listen)}\n`));
          if (failed) throw failed;
          yield* drain();
        }
        if (entry) { entry.push(new Uint8Array(0), true); yield* drain(); }
        zip.end();
        if (failed) throw failed;
        yield* drain();
      } finally { zip.terminate(); }
    }
    reply.header('Cache-Control', 'no-store').header('Content-Disposition', 'attachment; filename="slopify-listenbrainz.zip"').type('application/zip');
    return reply.send(Readable.from(archive()));
  });
  app.get('/api/history/export/koito.json', auth, async (req, reply) => {
    const user = uid(req);
    reconcileUnmatched(user);
    const username = (db.prepare('SELECT name FROM users WHERE id = ?').get(user) as any)?.name || '';
    const artistMbids = new Map((db.prepare('SELECT id, mbid FROM artists WHERE mbid IS NOT NULL').all() as any[]).map((a) => [a.id, a.mbid]));
    const rows = db.prepare(`SELECT p.track_id, p.at, p.client, t.title, t.artist, t.artists, t.artist_ids,
        t.album, t.album_artist, t.mbid, t.release_mbid, t.duration_ms, NULL AS artist_mbids_json
      FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.user_id = ?
      UNION ALL
      SELECT NULL AS track_id, at, client, title, artist, artist_names_json AS artists, '[]' AS artist_ids,
        album, '' AS album_artist, recording_mbid AS mbid, release_mbid, duration_ms, artist_mbids_json
      FROM unmatched_plays WHERE user_id = ? ORDER BY at`).iterate(user, user) as Iterable<any>;
    async function* koitoExport() {
      yield `{"version":"1","exported_at":${JSON.stringify(new Date().toISOString())},"user":${JSON.stringify(username)},"listens":[`;
      let first = true;
      for (const row of rows) {
        const artistIds = JSON.parse(row.artist_ids || '[]') as string[];
        const artistNames = JSON.parse(row.artists || '[]') as string[];
        const artistMbidsForRow = row.artist_mbids_json ? JSON.parse(row.artist_mbids_json) : [];
        const artists = artistNames.map((name, i) => ({
          image_url: '', mbid: artistMbidsForRow[i] || artistMbids.get(artistIds[i]) || null, is_primary: i === 0,
          aliases: [{ alias: name, source: 'Canonical', is_primary: true }],
        }));
        const album = {
          image_url: '', mbid: row.release_mbid || null,
          aliases: [{ alias: row.album, source: 'Canonical', is_primary: true }],
          various_artists: /^(various artists|various)$/i.test(row.album_artist || ''),
        };
        const listen = {
          listened_at: new Date(row.at).toISOString(), ...(row.client ? { client: row.client } : {}),
          track: { mbid: row.mbid || null, duration: Math.round((row.duration_ms || 0) / 1000), aliases: [{ alias: row.title, source: 'Canonical', is_primary: true }] },
          album, artists,
        };
        yield `${first ? '' : ','}${JSON.stringify(listen)}`; first = false;
      }
      yield ']}';
    }
    reply.header('Cache-Control', 'no-store').header('Content-Disposition', 'attachment; filename="koito_export.json"').type('application/json');
    return reply.send(Readable.from(koitoExport()));
  });
  app.post('/api/history/import', { ...auth, bodyLimit: 1024 * 1024 * 1024, config: { rateLimit: false } }, async (req: any, reply) => {
    const contentType = String(req.headers['content-type'] || '').split(';')[0];
    const zipped = contentType === 'application/zip';
    const koitoJson = contentType === 'application/vnd.koito+json';
    if (!req.body || typeof req.body[Symbol.asyncIterator] !== 'function') return reply.code(415).send({ error: 'upload a ListenBrainz JSONL file or ZIP export' });
    const matches = libraryMatches(libraryVersion(db));
    const user = uid(req);
    const add = db.prepare('INSERT OR IGNORE INTO plays (user_id, track_id, at, client) VALUES (?, ?, ?, ?)');
    const addMissing = db.prepare(`INSERT OR IGNORE INTO unmatched_plays
      (user_id, at, dedupe_key, title, artist, album, duration_ms, client, recording_mbid, release_mbid, artist_names_json, artist_mbids_json, genres_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const removeMissing = db.prepare('DELETE FROM unmatched_plays WHERE user_id = ? AND at = ? AND dedupe_key = ?');
    const hasMissing = db.prepare('SELECT 1 FROM unmatched_plays WHERE user_id = ? AND at = ? AND dedupe_key = ?');
    let line = '', bytes = 0, lines = 0, inserted = 0, unmatched = 0, duplicates = 0, invalid = 0, pending: any[] = [];
    let inflated = 0, listenFiles = 0;
    const decoder = new StringDecoder('utf8');
    const processText = (text: string, state: { line: string; decoder: StringDecoder }) => {
      const parts = (state.line + text).split('\n'); state.line = parts.pop() || '';
      for (const part of parts) {
        if (part.length > 2 * 1024 * 1024) throw new Error('record too large');
        consume(part.replace(/\r$/, ''));
      }
      if (state.line.length > 2 * 1024 * 1024) throw new Error('record too large');
    };
    const flush = () => {
      if (!pending.length) return;
      const batch = pending; pending = [];
      db.transaction(() => {
        for (const item of batch) {
          if (item.trackId) {
            const wasMissing = hasMissing.get(user, item.at, item.dedupeKey);
            if (wasMissing) removeMissing.run(user, item.at, item.dedupeKey);
            const changed = add.run(user, item.trackId, item.at, item.client).changes;
            if (wasMissing) duplicates++;
            else if (changed) inserted++;
            else duplicates++;
          } else if (addMissing.run(user, item.at, item.dedupeKey, item.title, item.artist, item.album,
            item.durationMs, item.client, item.recordingMbid, item.releaseMbid, item.artistNamesJson, item.artistMbidsJson, item.genresJson).changes) {
            inserted++; unmatched++;
          } else duplicates++;
        }
      })();
    };
    const consume = (raw: string | any) => {
      if (typeof raw === 'string' && !raw.trim()) return;
      lines++;
      let value: any; try { value = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { invalid++; return; }
      // ListenBrainz JSONL and Koito's ListenBrainz-compatible listen objects.
      const metadata = value?.track_metadata || value?.metadata || {};
      const primaryAlias = (item: any) => item?.aliases?.find((a: any) => a?.is_primary)?.alias || item?.aliases?.[0]?.alias;
      const primaryArtist = value?.artists?.find((a: any) => a?.is_primary) || value?.artists?.[0];
      const title = metadata.track_name || value?.track?.title || primaryAlias(value?.track) || value?.track_name;
      const artist = metadata.artist_name || primaryArtist?.name || primaryAlias(primaryArtist) || value?.artist_name || value?.artist;
      const listened = value?.listened_at ?? value?.timestamp ?? value?.at;
      const at = typeof listened === 'number' ? (listened < 100000000000 ? listened * 1000 : listened) : Date.parse(String(listened || ''));
      if (!title || !artist || !Number.isSafeInteger(at) || at < 0 || at > Date.now() + 86400000) { invalid++; return; }
      const dedupeKey = historyMatchKey(title, artist);
      const id = matches.get(dedupeKey);
      const source = String(value?.client || metadata?.additional_info?.submission_client || (koitoJson ? 'koito-import' : 'listenbrainz-import')).slice(0, 80);
      const trackDuration = Number(value?.track?.duration ?? metadata?.additional_info?.duration ?? 0);
      const durationMs = Math.round(trackDuration > 0 && trackDuration < 86400 ? trackDuration * 1000 : Number(metadata?.additional_info?.duration_ms || 0));
      const artistNames = (Array.isArray(value?.artists) ? value.artists : []).map((a: any) => a?.name || primaryAlias(a)).filter((n: any) => typeof n === 'string').slice(0, 20).map((n: string) => n.slice(0, 256));
      if (!artistNames.length) artistNames.push(String(artist).slice(0, 256));
      const artistMbids = (Array.isArray(value?.artists) ? value.artists.map((a: any) => a?.mbid) : metadata?.additional_info?.artist_mbids || []).filter((m: any) => typeof m === 'string').slice(0, 20).map((m: string) => m.slice(0, 128));
      const album = metadata.release_name || primaryAlias(value?.album) || value?.album_name || null;
      const rawGenres = metadata?.additional_info?.genres || metadata?.genres || value?.genres || value?.track?.genres || [];
      const genres = (Array.isArray(rawGenres) ? rawGenres : typeof rawGenres === 'string' ? rawGenres.split(/[;,]/) : [])
        .map((g: any) => typeof g === 'string' ? g : g?.name).filter((g: any) => typeof g === 'string' && g.trim()).slice(0, 30).map((g: string) => g.trim().slice(0, 128));
      pending.push({
        trackId: id || null, at, dedupeKey, title: String(title).slice(0, 512), artist: String(artist).slice(0, 512), album: album ? String(album).slice(0, 512) : null,
        durationMs: Number.isSafeInteger(durationMs) && durationMs > 0 && durationMs <= 86400000 ? durationMs : 0,
        client: source,
        recordingMbid: String(value?.track?.mbid || metadata?.additional_info?.recording_mbid || '').slice(0, 128) || null,
        releaseMbid: String(value?.album?.mbid || metadata?.additional_info?.release_mbid || '').slice(0, 128) || null,
        artistNamesJson: JSON.stringify(artistNames), artistMbidsJson: JSON.stringify(artistMbids), genresJson: JSON.stringify(genres),
      });
      if (pending.length >= 1000) flush();
    };
    try {
      const unzip = zipped ? new Unzip((file) => {
        if (!/^listens\/\d{4}\/\d{2}\.jsonl$/i.test(file.name)) return;
        listenFiles++;
        const state = { line: '', decoder: new StringDecoder('utf8') };
        file.ondata = (error, data, final) => {
          if (error) throw error;
          inflated += data.length;
          if (inflated > 2 * 1024 * 1024 * 1024) throw new Error('expanded archive exceeds 2 GiB limit');
          processText(state.decoder.write(data), state);
          if (final) { state.line += state.decoder.end(); if (state.line.trim()) consume(state.line); }
        };
        file.start();
      }) : null;
      const koitoReader = koitoJson ? new KoitoHistoryJsonReader((record) => consume(record)) : null;
      unzip?.register(UnzipInflate); unzip?.register(UnzipPassThrough);
      for await (const chunk of req.body as AsyncIterable<Buffer | string>) {
        const bytesChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        bytes += bytesChunk.length;
        if (bytes > 1024 * 1024 * 1024) return reply.code(413).send({ error: 'import exceeds 1 GiB limit' });
        if (unzip) unzip.push(bytesChunk);
        else if (koitoReader) koitoReader.push(decoder.write(bytesChunk));
        else processText(decoder.write(bytesChunk), { get line() { return line; }, set line(value) { line = value; }, decoder });
      }
      if (unzip) unzip.push(new Uint8Array(0), true);
      else if (koitoReader) { koitoReader.push(decoder.end()); koitoReader.finish(); }
      else { line += decoder.end(); if (line.trim()) consume(line); }
      if (zipped && !listenFiles) return reply.code(400).send({ error: 'ZIP has no ListenBrainz listens JSONL files' });
      flush();
    } catch (e: any) {
      req.log.warn({ err: e }, 'listening history import stopped');
      return reply.code(400).send({ error: 'could not read listening history upload' });
    }
    return { ok: true, lines, imported: inserted, duplicates, unmatched, invalid };
  });
  app.delete('/api/history', auth, async (req) => {
    const user = uid(req);
    const reset = db.transaction(() => {
      const plays = db.prepare('DELETE FROM plays WHERE user_id = ?').run(user).changes;
      const unmatched = db.prepare('DELETE FROM unmatched_plays WHERE user_id = ?').run(user).changes;
      const events = db.prepare('DELETE FROM play_events WHERE user_id = ?').run(user).changes;
      db.prepare('DELETE FROM history_reconcile WHERE user_id = ?').run(user);
      return { plays, unmatched, events };
    });
    return { ok: true, ...reset() };
  });

  app.post('/api/history/unmatched/match', auth, async (req: any, reply) => {
    const body = req.body || {};
    const at = Number(body.at), dedupeKey = String(body.dedupeKey || ''), trackId = String(body.trackId || '');
    const matchAll = body.matchAll === true;
    if ((!matchAll && (!Number.isSafeInteger(at) || at < 0)) || !dedupeKey || dedupeKey.length > 1024 || !trackId || trackId.length > 256) {
      return reply.code(400).send({ error: 'invalid match request' });
    }
    const user = uid(req);
    const result = db.transaction(() => {
      const unmatched = matchAll
        ? db.prepare('SELECT at, client FROM unmatched_plays WHERE user_id = ? AND dedupe_key = ?').all(user, dedupeKey) as any[]
        : [db.prepare('SELECT at, client FROM unmatched_plays WHERE user_id = ? AND at = ? AND dedupe_key = ?').get(user, at, dedupeKey) as any].filter(Boolean);
      if (!unmatched.length) return { error: 'missing' };
      if (!db.prepare('SELECT 1 FROM tracks WHERE id = ?').get(trackId)) return 'missing';
      const addPlay = db.prepare('INSERT OR IGNORE INTO plays (user_id, track_id, at, client) VALUES (?, ?, ?, ?)');
      const removePlay = db.prepare('DELETE FROM unmatched_plays WHERE user_id = ? AND at = ? AND dedupe_key = ?');
      let matched = 0;
      for (const play of unmatched) {
        addPlay.run(user, trackId, play.at, play.client);
        matched += removePlay.run(user, play.at, dedupeKey).changes;
      }
      return { matched };
    })();
    if (result === 'missing' || (typeof result === 'object' && 'error' in result)) return reply.code(404).send({ error: 'history item or library track not found' });
    return { ok: true, matched: (result as any).matched };
  });

  // Match a whole imported album/artist by reconciling its unmatched listens
  // against tracks credited to the selected library entity. Only unique
  // normalized track matches are promoted; ambiguous or missing tracks stay
  // in unmatched history for a deliberate per-track match later.
  app.post('/api/history/unmatched/match-collection', auth, async (req: any, reply) => {
    const body = req.body || {};
    const kind = body.kind === 'album' || body.kind === 'artist' ? body.kind : null;
    const targetId = String(body.targetId || '');
    const sourceName = String(body.sourceName || '').trim();
    const sourceArtist = String(body.sourceArtist || '').trim();
    if (!kind || !targetId || targetId.length > 256 || !sourceName || sourceName.length > 512 || sourceArtist.length > 512 || (kind === 'album' && !sourceArtist)) {
      return reply.code(400).send({ error: 'invalid collection match request' });
    }
    const target = kind === 'album'
      ? db.prepare('SELECT id FROM albums WHERE id = ?').get(targetId)
      : db.prepare('SELECT id, name FROM artists WHERE id = ?').get(targetId) as any;
    if (!target) return reply.code(404).send({ error: 'history item or library collection not found' });

    const targetTracks = kind === 'album'
      ? db.prepare('SELECT id, title, artist FROM tracks WHERE album_id = ? ORDER BY disc_no, track_no, rowid').all(targetId) as any[]
      : db.prepare(`SELECT t.id, t.title, t.artist FROM tracks t
          WHERE EXISTS (SELECT 1 FROM json_each(t.artist_ids) WHERE value = ?)
          ORDER BY t.rowid`).all(targetId) as any[];
    const byKey = new Map<string, any[]>();
    for (const track of targetTracks) {
      const key = historyMatchKey(track.title, track.artist);
      const rows = byKey.get(key) || []; rows.push(track); byKey.set(key, rows);
    }
    const sourceKey = normalizeHistoryName(sourceName);
    const sourceArtistKey = normalizeHistoryName(sourceArtist);
    const user = uid(req);
    const result = db.transaction(() => {
      const candidates = kind === 'album'
        ? db.prepare(`SELECT at, dedupe_key, title, artist, album, artist_names_json, client FROM unmatched_plays
            WHERE user_id = ? AND lower(album) = lower(?) AND lower(artist) = lower(?)`).all(user, sourceName, sourceArtist) as any[]
        : db.prepare(`SELECT at, dedupe_key, title, artist, album, artist_names_json, client FROM unmatched_plays
            WHERE user_id = ? AND (EXISTS (SELECT 1 FROM json_each(unmatched_plays.artist_names_json) WHERE lower(value) = lower(?))
              OR (artist_names_json IN ('[]', '') AND lower(artist) = lower(?)))`).all(user, sourceName, sourceName) as any[];
      const addPlay = db.prepare('INSERT OR IGNORE INTO plays (user_id, track_id, at, client) SELECT ?, ?, at, client FROM unmatched_plays WHERE user_id = ? AND at = ? AND dedupe_key = ?');
      const remove = db.prepare('DELETE FROM unmatched_plays WHERE user_id = ? AND at = ? AND dedupe_key = ?');
      let matched = 0, inScope = 0;
      for (const row of candidates) {
        if (kind === 'album') {
          if (normalizeHistoryName(row.album) !== sourceKey || normalizeHistoryName(row.artist) !== sourceArtistKey) continue;
        } else {
          let names: unknown[] = [];
          try { names = JSON.parse(row.artist_names_json || '[]'); } catch { /* malformed legacy metadata */ }
          if (!Array.isArray(names) || !names.length) names = [row.artist];
          if (!Array.isArray(names) || !names.some((name) => normalizeHistoryName(name) === sourceKey)) continue;
        }
        inScope++;
        const keys = kind === 'artist'
          ? [...byKey.keys()].filter((key) => JSON.parse(key)[0] === normalizeHistoryName(row.title))
          : [historyMatchKey(row.title, row.artist)];
        const possible = keys.flatMap((key) => byKey.get(key) || []);
        if (possible.length !== 1) continue;
        addPlay.run(user, possible[0].id, user, row.at, row.dedupe_key);
        matched += remove.run(user, row.at, row.dedupe_key).changes;
      }
      return { matched, remaining: inScope - matched };
    })();
    return { ok: true, ...result };
  });

  // --- likes ---
  app.get('/api/likes', auth, async (req) => {
    const rows = db.prepare('SELECT track_id, at FROM likes WHERE user_id = ? ORDER BY at DESC').all(uid(req)) as any[];
    const at = Object.fromEntries(rows.map((r) => [r.track_id, r.at]));
    const full = (req.query as any).full === '1';
    return full ? { at, items: tracksByIds(db, rows.map((r) => r.track_id)) } : { at };
  });
  // Only ids of tracks the library has go into a playlist (a 32-hex id, and a
  // row for it): a client cannot fill the database with strings nothing reads.
  const TRACK_ID = /^[0-9a-f]{32}$/;
  const hasTrack = db.prepare('SELECT 1 FROM tracks WHERE id = ?');
  const knownTracks = (ids: string[]) => ids.filter((t) => TRACK_ID.test(t) && hasTrack.get(t));
  const PLAYLIST_MAX = 10000;
  // Gone from Your Library: its place there (and in a folder) goes too, so
  // saving it again brings it back at the top, like anything new.
  const forgetPlace = (u: string, id: string) => db.prepare('DELETE FROM library_order WHERE user_id = ? AND item_id = ?').run(u, id);
  // A like on a track, or on an album (saved to Your Library).
  const isAlbum = (id: string) => !!db.prepare('SELECT 1 FROM albums WHERE id = ?').get(id);
  // A "like" on an artist is a follow (the artist page's Follow button).
  const isArtist = (id: string) => !!db.prepare('SELECT 1 FROM artists WHERE id = ?').get(id);
  app.put('/api/likes/:id', auth, async (req, reply) => {
    const id = (req.params as any).id as string;
    const at = Number((req.body as any)?.at) || Date.now();
    if (!/^[0-9a-f]{32}$/.test(id)) return reply.code(404).send({ error: 'no such item' });
    if (isAlbum(id)) { db.prepare('INSERT INTO album_likes (user_id, album_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(uid(req), id, at); return { ok: true, at, album: true }; }
    if (isArtist(id)) { db.prepare('INSERT INTO artist_follows (user_id, artist_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(uid(req), id, at); return { ok: true, at, artist: true }; }
    if (!hasTrack.get(id)) return reply.code(404).send({ error: 'no such item' });
    db.prepare('INSERT INTO likes (user_id, track_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(uid(req), id, at);
    (app as any).sessionLike?.(uid(req), id, true, at);
    return { ok: true, at };
  });
  app.delete('/api/likes/:id', auth, async (req) => {
    const id = (req.params as any).id as string;
    if (isAlbum(id)) { db.prepare('DELETE FROM album_likes WHERE user_id = ? AND album_id = ?').run(uid(req), id); forgetPlace(uid(req), id); return { ok: true, album: true }; }
    if (isArtist(id)) { db.prepare('DELETE FROM artist_follows WHERE user_id = ? AND artist_id = ?').run(uid(req), id); forgetPlace(uid(req), id); return { ok: true, artist: true }; }
    db.prepare('DELETE FROM likes WHERE user_id = ? AND track_id = ?').run(uid(req), id); (app as any).sessionLike?.(uid(req), id, false, Date.now()); return { ok: true };
  });
  // Artists followed (Your Library shows them beside saved albums and playlists).
  app.get('/api/likes/artists', auth, async (req) => {
    const rows = db.prepare('SELECT a.*, f.at FROM artist_follows f JOIN artists a ON a.id = f.artist_id WHERE f.user_id = ? ORDER BY f.at DESC').all(uid(req)) as any[];
    return { items: rows.map((a) => ({ id: a.id, name: a.name, image: a.image_hash, trackCount: a.track_count, albumCount: a.album_count, followedAt: a.at })) };
  });
  // Albums saved to Your Library.
  app.get('/api/likes/albums', auth, async (req) => {
    const rows = db.prepare('SELECT a.*, l.at FROM album_likes l JOIN albums a ON a.id = l.album_id WHERE l.user_id = ? ORDER BY l.at DESC').all(uid(req)) as any[];
    return { items: rows.map((a) => ({ id: a.id, name: a.name, artist: a.artist, artistId: a.artist_id, year: a.year, trackCount: a.track_count, durationMs: a.duration_ms, cover: a.cover_hash, addedAt: a.added_at, likedAt: a.at })) };
  });

  // Profile picture: one JPEG/PNG/WebP per user, rendered like a cover.
  const avatarPath = (u: string) => path.join(dataDir, 'avatars', `${u}.jpg`);
  app.get('/api/users/:id/avatar', async (req, reply) => {
    const p = avatarPath(String((req.params as any).id).replace(/[^\w-]/g, ''));
    if (!fs.existsSync(p)) return reply.code(404).send();
    // Revalidate every time (cheap 304s): a max-age split the header and the
    // settings menu into separately-cached copies that disagreed after an
    // avatar change.
    const st = fs.statSync(p);
    const tag = `"${st.mtimeMs}-${st.size}"`;
    reply.header('Cache-Control', 'private, no-cache').header('ETag', tag).type('image/jpeg');
    if (req.headers['if-none-match'] === tag) return reply.code(304).send();
    return reply.send(fs.createReadStream(p));
  });
  const rawBody = async (req: any) => { const chunks: Buffer[] = []; let n = 0; for await (const c of req.raw) { n += c.length; if (n > 12 * 1024 * 1024) throw new Error('too large'); chunks.push(c); } return Buffer.concat(chunks); };
  app.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/octet-stream'], (_req, _payload, done) => done(null, undefined));
  app.post('/api/users/me/avatar', auth, async (req, reply) => {
    let bytes: Buffer; try { bytes = await rawBody(req); } catch { return reply.code(413).send({ error: 'too large' }); }
    const { default: sharp } = await import('sharp');
    fs.mkdirSync(path.join(dataDir, 'avatars'), { recursive: true });
    try { await sharp(bytes, { failOn: 'none' }).rotate().resize(512, 512, { fit: 'cover' }).jpeg({ quality: 85 }).toFile(avatarPath(uid(req))); } catch { return reply.code(400).send({ error: 'not an image' }); }
    return { ok: true };
  });

  // --- playlists ---
  // cover: the picture's hash (mosaic.ts), so a client knows when it changed.
  const plOut = (p: any) => ({ id: p.id, name: p.name, userId: p.user_id, created: p.created, updated: p.updated, trackCount: p.track_count ?? 0, cover: playlistCover(db, p.id, p.cover_hash ?? null).hash, aiPrompt: p.ai_prompt ?? null });
  const listPl = db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM playlist_tracks x WHERE x.playlist_id = p.id) AS track_count
    FROM playlists p WHERE p.user_id = ? ORDER BY p.updated DESC`);
  const onePl = db.prepare(listPl.source.replace('WHERE p.user_id = ? ORDER BY p.updated DESC', 'WHERE p.id = ? AND p.user_id = ?'));
  app.get('/api/playlists', auth, async (req) => ({ items: (listPl.all(uid(req)) as any[]).map(plOut) }));
  const PlBody = z.object({ name: z.string().min(1).max(120), trackIds: z.array(z.string().max(64)).max(5000).optional() });
  app.post('/api/playlists', auth, async (req, reply) => {
    const b = PlBody.safeParse(req.body); if (!b.success) return reply.code(400).send({ error: 'name required' });
    const id = playlistId(), now = Date.now();
    db.transaction(() => {
      db.prepare('INSERT INTO playlists (id, user_id, name, created, updated) VALUES (?, ?, ?, ?, ?)').run(id, uid(req), b.data.name, now, now);
      knownTracks(b.data.trackIds ?? []).forEach((t, i) => db.prepare('INSERT INTO playlist_tracks (playlist_id, pos, track_id, added) VALUES (?, ?, ?, ?)').run(id, i, t, now));
    })();
    return { id, name: b.data.name };
  });
  const own = (req: any, id: string) => db.prepare('SELECT * FROM playlists WHERE id = ? AND user_id = ?').get(id, uid(req)) as any;
  app.get('/api/playlists/:id', auth, async (req, reply) => {
    const p = onePl.get((req.params as any).id, uid(req)) as any; if (!p) return reply.code(404).send({ error: 'no such playlist' });
    const ids = (db.prepare('SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY pos').all(p.id) as any[]).map((r) => r.track_id);
    return { ...plOut(p), tracks: tracksByIds(db, ids) };
  });
  app.patch('/api/playlists/:id', auth, async (req, reply) => {
    const p = own(req, (req.params as any).id); if (!p) return reply.code(404).send({ error: 'no such playlist' });
    const b = z.object({ name: z.string().min(1).max(120) }).safeParse(req.body); if (!b.success) return reply.code(400).send({ error: 'name required' });
    db.prepare('UPDATE playlists SET name = ?, updated = ? WHERE id = ?').run(b.data.name, Date.now(), p.id); return { ok: true };
  });
  app.post('/api/playlists/:id/cover', auth, async (req, reply) => {
    const p = own(req, (req.params as any).id); if (!p) return reply.code(404).send({ error: 'no such playlist' });
    let bytes: Buffer; try { bytes = await rawBody(req); } catch { return reply.code(413).send({ error: 'too large' }); }
    try { const { hash } = await storeArtwork(cacheDir, bytes); db.prepare('UPDATE playlists SET cover_hash = ?, updated = ? WHERE id = ?').run(hash, Date.now(), p.id); return { ok: true, cover: hash }; }
    catch { return reply.code(400).send({ error: 'not an image' }); }
  });
  app.delete('/api/playlists/:id', auth, async (req, reply) => {
    const p = own(req, (req.params as any).id); if (!p) return reply.code(404).send({ error: 'no such playlist' });
    db.transaction(() => { db.prepare('DELETE FROM playlists WHERE id = ?').run(p.id); forgetPlace(uid(req), p.id); })(); return { ok: true };
  });
  // Track edits: add (append), remove (by position), move (from -> to). Positions are renumbered after each.
  const renumber = db.prepare(`WITH o AS (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY pos) - 1 AS n FROM playlist_tracks WHERE playlist_id = ?) UPDATE playlist_tracks SET pos = (SELECT n FROM o WHERE o.r = playlist_tracks.rowid) WHERE playlist_id = ?`);
  app.post('/api/playlists/:id/tracks', auth, async (req, reply) => {
    const p = own(req, (req.params as any).id); if (!p) return reply.code(404).send({ error: 'no such playlist' });
    const b = z.object({ trackIds: z.array(z.string().max(64)).min(1).max(2000) }).safeParse(req.body); if (!b.success) return reply.code(400).send({ error: 'trackIds required' });
    const ids = knownTracks(b.data.trackIds);
    const have = (db.prepare('SELECT COUNT(*) n FROM playlist_tracks WHERE playlist_id = ?').get(p.id) as any).n as number;
    if (have + ids.length > PLAYLIST_MAX) return reply.code(400).send({ error: `a playlist holds at most ${PLAYLIST_MAX} songs` });
    db.transaction(() => {
      let pos = ((db.prepare('SELECT COALESCE(MAX(pos), -1) m FROM playlist_tracks WHERE playlist_id = ?').get(p.id) as any).m as number) + 1;
      for (const t of ids) db.prepare('INSERT INTO playlist_tracks (playlist_id, pos, track_id, added) VALUES (?, ?, ?, ?)').run(p.id, pos++, t, Date.now());
      db.prepare('UPDATE playlists SET updated = ? WHERE id = ?').run(Date.now(), p.id);
    })();
    return { ok: true };
  });
  // Which of these songs the playlist already has, so a client can ask before
  // adding one again (the add itself always appends, duplicates included).
  // Each id once, in the order given.
  app.post('/api/playlists/:id/contains', auth, async (req, reply) => {
    const p = own(req, (req.params as any).id); if (!p) return reply.code(404).send({ error: 'no such playlist' });
    const b = z.object({ trackIds: z.array(z.string().max(64)).min(1).max(2000) }).safeParse(req.body); if (!b.success) return reply.code(400).send({ error: 'trackIds required' });
    const have = new Set((db.prepare('SELECT track_id FROM playlist_tracks WHERE playlist_id = ?').all(p.id) as any[]).map((r) => r.track_id as string));
    return { ids: [...new Set(b.data.trackIds)].filter((t) => have.has(t)) };
  });
  app.delete('/api/playlists/:id/tracks/:pos', auth, async (req, reply) => {
    const p = own(req, (req.params as any).id); if (!p) return reply.code(404).send({ error: 'no such playlist' });
    db.transaction(() => { db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ? AND pos = ?').run(p.id, Number((req.params as any).pos)); renumber.run(p.id, p.id); db.prepare('UPDATE playlists SET updated = ? WHERE id = ?').run(Date.now(), p.id); })();
    return { ok: true };
  });
  app.post('/api/playlists/:id/move', auth, async (req, reply) => {
    const p = own(req, (req.params as any).id); if (!p) return reply.code(404).send({ error: 'no such playlist' });
    const b = z.object({ from: z.number().int().min(0), to: z.number().int().min(0) }).safeParse(req.body); if (!b.success) return reply.code(400).send({ error: 'from/to required' });
    db.transaction(() => {
      const rows = db.prepare('SELECT track_id, added FROM playlist_tracks WHERE playlist_id = ? ORDER BY pos').all(p.id) as any[];
      if (b.data.from >= rows.length || b.data.to >= rows.length) return;
      const [m] = rows.splice(b.data.from, 1); rows.splice(b.data.to, 0, m);
      db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(p.id);
      rows.forEach((r, i) => db.prepare('INSERT INTO playlist_tracks (playlist_id, pos, track_id, added) VALUES (?, ?, ?, ?)').run(p.id, i, r.track_id, r.added));
      db.prepare('UPDATE playlists SET updated = ? WHERE id = ?').run(Date.now(), p.id);
    })();
    return { ok: true };
  });

  // --- plays + home ---
  app.post('/api/plays', auth, async (req, reply) => {
    const b = z.object({ trackId: z.string().regex(/^[0-9a-f]{32}$/), at: z.number().optional(), client: z.string().max(80).optional(), ctx: z.string().max(80).nullish(), picked: z.boolean().optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'trackId required' });
    const at = b.data.at ?? Date.now();
    // The same track again within 60 s is the same play.
    const last = db.prepare('SELECT track_id, at FROM plays WHERE user_id = ? ORDER BY at DESC LIMIT 1').get(uid(req)) as any;
    if (last && last.track_id === b.data.trackId && Math.abs(at - last.at) < 60000) return { ok: true, dup: true };
    db.prepare('INSERT OR IGNORE INTO plays (user_id, track_id, at, client, src) VALUES (?, ?, ?, ?, ?)').run(uid(req), b.data.trackId, at, b.data.client ?? null, playSrc(db, uid(req), b.data.trackId, b.data.ctx, b.data.picked === true));
    if (b.data.client !== 'import' && b.data.client !== 'offline') (app as any).scrobbleStart?.(uid(req), b.data.trackId, at);
    return { ok: true };
  });
  // The albums of the newest plays, newest first: read down the play log
  // (it is indexed by time) until there are enough, not grouped over all of
  // it. On an account with 137,000 plays the grouped query took 160 ms, and
  // Home asked it twice: every other request waited behind that (11-14).
  const playsDown = db.prepare('SELECT t.album_id AS id FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.user_id = ? AND p.at < ? ORDER BY p.at DESC');
  const lastAlbums = (u: string, n: number, before = Number.MAX_SAFE_INTEGER): string[] => {
    const ids = new Set<string>();
    for (const r of playsDown.iterate(u, before) as Iterable<{ id: string | null }>) { if (r.id) ids.add(r.id); if (ids.size >= n) break; }
    return [...ids];
  };
  const firstSrcAt = db.prepare('SELECT at FROM plays INDEXED BY plays_user_src WHERE user_id = ? AND src IS NOT NULL ORDER BY at LIMIT 1');
  app.get('/api/home', auth, async (req) => {
    const u = uid(req);
    const recentAlbumIds = lastAlbums(u, 24);
    const recentAlbums = recentAlbumIds.length ? (db.prepare(`SELECT * FROM albums WHERE id IN (${recentAlbumIds.map(() => '?').join(',')})`).all(...recentAlbumIds) as any[]) : [];
    const byId = new Map(recentAlbums.map((a) => [a.id, a]));
    const since = Date.now() - 28 * 86400000;
    const top = db.prepare('SELECT track_id, COUNT(*) n, MAX(at) last FROM plays WHERE user_id = ? AND at > ? GROUP BY track_id ORDER BY n DESC, last DESC LIMIT 50').all(u, since) as any[];
    const plays = new Map(top.map((r) => [r.track_id, r.n]));
    const newest = db.prepare('SELECT * FROM albums ORDER BY added_at DESC, sort_name LIMIT 24').all() as any[];
    const out = (a: any) => ({ id: a.id, name: a.name, artist: a.artist, artistId: a.artist_id, year: a.year, trackCount: a.track_count, cover: a.cover_hash });
    // Home's shortcuts: the latest album, playlist and artist the listener
    // picked and played from (playsrc.ts), not whatever played last. Under
    // them, the albums of the history from before plays carried that.
    const srcs = recentSrcs(db, u, 24);
    const recents: any[] = [];
    for (const s of srcs) {
      if (s.kind === 'album') { const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(s.id) as any; if (a) recents.push({ kind: 'album', ...out(a) }); }
      else if (s.kind === 'playlist') { const p = onePl.get(s.id, u) as any; if (p) recents.push({ kind: 'playlist', ...plOut(p) }); }
      else if (s.kind === 'artist') { const a = db.prepare('SELECT id, name, image_hash FROM artists WHERE id = ?').get(s.id) as any; if (a) recents.push({ kind: 'artist', id: a.id, name: a.name, image: a.image_hash }); }
    }
    const firstSrc = (firstSrcAt.get(u) as any)?.at as number | null;
    const older = firstSrc == null ? recentAlbumIds : lastAlbums(u, 8, firstSrc);
    for (const id of older) {
      if (recents.length >= 24) break;
      if (recents.some((r) => r.kind === 'album' && r.id === id)) continue;
      const a = byId.get(id) || db.prepare('SELECT * FROM albums WHERE id = ?').get(id) as any;
      if (a) recents.push({ kind: 'album', ...out(a) });
    }
    return { recents, recentAlbums: recentAlbumIds.map((id) => byId.get(id)).filter(Boolean).map(out), topTracks: tracksByIds(db, top.map((r) => r.track_id)).map((t) => ({ ...t, plays: plays.get(t.id) })), newestAlbums: newest.map(out) };
  });
  // Your Top Songs <year>: the most played songs of each calendar year, from
  // the account's own plays only (live and imported Spotify history alike),
  // back to the first year there is any. Years are local to the browser (tzo).
  const TOP_SONGS_MIN = 10; // distinct songs before a year gets a playlist
  app.get('/api/top-songs', auth, async (req) => {
    const u = uid(req); const shift = (Number((req.query as any).tzo) || 0) * 60000;
    const rows = db.prepare(`WITH per AS (
        SELECT CAST(strftime('%Y', (p.at - ?) / 1000, 'unixepoch') AS INTEGER) y, p.track_id, COUNT(*) n, MAX(p.at) last
        FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.user_id = ? GROUP BY y, p.track_id),
      ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY y ORDER BY n DESC, last DESC) r, COUNT(*) OVER (PARTITION BY y) songs, SUM(n) OVER (PARTITION BY y) plays FROM per)
      SELECT y, track_id, songs, plays FROM ranked WHERE r = 1 ORDER BY y DESC`).all(shift, u) as any[];
    const top = new Map(tracksByIds(db, rows.map((r) => r.track_id)).map((t) => [t.id, t]));
    return { years: rows.filter((r) => r.songs >= TOP_SONGS_MIN).map((r) => ({ year: r.y, songs: r.songs, plays: r.plays, top: top.get(r.track_id) || null })) };
  });
  app.get('/api/top-songs/:year', auth, async (req, reply) => {
    const y = Number((req.params as any).year); if (!Number.isInteger(y) || y < 1970 || y > 9999) return reply.code(400).send({ error: 'year required' });
    const shift = (Number((req.query as any).tzo) || 0) * 60000;
    const ids = (db.prepare(`SELECT p.track_id, COUNT(*) n, MAX(p.at) last FROM plays p JOIN tracks t ON t.id = p.track_id
      WHERE p.user_id = ? AND p.at >= ? AND p.at < ? GROUP BY p.track_id ORDER BY n DESC, last DESC LIMIT 100`)
      .all(uid(req), Date.UTC(y, 0, 1) + shift, Date.UTC(y + 1, 0, 1) + shift) as any[]).map((r) => r.track_id);
    return { year: y, items: tracksByIds(db, ids) };
  });
  // Listening history: a page of recent plays, or the stats for a range
  // (streams, minutes, top tracks/artists/albums/genres, per-day counts,
  // and the same numbers for the range before it).
  app.get('/api/history', auth, async (req) => {
    const q = req.query as any; const u = uid(req);
    reconcileUnmatched(u);
    const rowsOf = (ids: string[]) => new Map(tracksByIds(db, [...new Set(ids)]).map((t) => [t.id, t]));
    if (q.range) {
      const scope = q.scope === 'missing' || q.scope === 'library' ? q.scope : 'all';
      const tzo = Number(q.tzo) || 0; // minutes, as the browser reports it
      const now = Date.now();
      const dayStart = (t: number) => { const d = new Date(t - tzo * 60000); d.setUTCHours(0, 0, 0, 0); return d.getTime() + tzo * 60000; };
      const spans: Record<string, number> = { today: 1, week: 7, '4w': 28, '6m': 183, year: 366 };
      let from = 0, prevFrom = 0;
      if (q.range === 'today') { from = dayStart(now); prevFrom = from - 86400000; }
      else if (q.range === 'week') { const d = new Date(now - tzo * 60000); const back = (d.getUTCDay() + 6) % 7; from = dayStart(now) - back * 86400000; prevFrom = from - 7 * 86400000; }
      else if (q.range === 'year') { const d = new Date(now - tzo * 60000); from = Date.UTC(d.getUTCFullYear(), 0, 1) + tzo * 60000; prevFrom = Date.UTC(d.getUTCFullYear() - 1, 0, 1) + tzo * 60000; }
      else if (spans[q.range]) { from = now - spans[q.range] * 86400000; prevFrom = from - spans[q.range] * 86400000; }
      const plays = scope === 'missing' ? [] : db.prepare('SELECT track_id, at FROM plays WHERE user_id = ? AND at >= ? ORDER BY at DESC').all(u, prevFrom) as any[];
      const missingPlays = scope === 'library' ? [] : db.prepare('SELECT at, dedupe_key, title, artist, album, duration_ms, artist_names_json, genres_json FROM unmatched_plays WHERE user_id = ? AND at >= ? ORDER BY at DESC').all(u, prevFrom) as any[];
      const by = rowsOf(plays.map((r) => r.track_id));
      const stats = (rows: any[], missing: any[]) => {
        let minutes = 0; const tr = new Map<string, any>(), ar = new Map<string, any>(), al = new Map<string, any>(), ge = new Map<string, number>(), days = new Set<number>();
        for (const r of rows) {
          const t = by.get(r.track_id); if (!t) continue;
          const secs = t.durationMs / 1000; minutes += secs / 60; days.add(dayStart(r.at));
          const T = tr.get(t.id) || { id: t.id, name: t.title, artist: t.artist, artistId: t.artistIds[0] || null, albumId: t.albumId, count: 0, seconds: 0 }; T.count++; T.seconds += secs; tr.set(t.id, T);
          t.artistIds.forEach((aid: string, i: number) => { const A = ar.get(aid) || { artistId: aid, name: t.artists[i], count: 0, seconds: 0 }; A.count++; A.seconds += secs; ar.set(aid, A); });
          const L = al.get(t.albumId) || { albumId: t.albumId, name: t.album, artist: t.albumArtist, count: 0, seconds: 0 }; L.count++; L.seconds += secs; al.set(t.albumId, L);
          for (const g of t.genres) ge.set(g, (ge.get(g) || 0) + 1);
        }
        for (const r of missing) {
          const secs = (r.duration_ms || 0) / 1000; minutes += secs / 60; days.add(dayStart(r.at));
          const key = r.dedupe_key || historyMatchKey(r.title, r.artist);
          const T = tr.get(key) || { id: null, name: r.title, artist: r.artist, artistId: null, albumId: null, count: 0, seconds: 0, matchKey: key, matchAt: r.at, matchTitle: r.title, matchArtist: r.artist };
          T.count++; T.seconds += secs; tr.set(key, T);
          let names: string[] = []; let genres: string[] = [];
          try { names = JSON.parse(r.artist_names_json || '[]'); } catch { /* malformed legacy metadata */ }
          try { genres = JSON.parse(r.genres_json || '[]'); } catch { /* malformed legacy metadata */ }
          if (!Array.isArray(names) || !names.length) names = [r.artist];
          for (const name of names.filter((v: any) => typeof v === 'string')) {
            const artistKey = String(name).trim().toLocaleLowerCase(); if (!artistKey) continue;
            const A = ar.get(artistKey) || { artistId: null, name: String(name), count: 0, seconds: 0, matchKey: key, matchAt: r.at, matchTitle: r.title, matchArtist: r.artist, matchSourceName: String(name) };
            A.count++; A.seconds += secs; ar.set(artistKey, A);
          }
          if (r.album) {
            const albumKey = `${String(r.album).toLocaleLowerCase()}\u0000${String(r.artist).toLocaleLowerCase()}`;
            const L = al.get(albumKey) || { albumId: null, name: r.album, artist: r.artist, count: 0, seconds: 0, matchKey: key, matchAt: r.at, matchTitle: r.title, matchArtist: r.artist, matchSourceName: r.album, matchSourceArtist: r.artist };
            L.count++; L.seconds += secs; al.set(albumKey, L);
          }
          for (const genre of Array.isArray(genres) ? genres : []) if (typeof genre === 'string' && genre.trim()) ge.set(genre.trim(), (ge.get(genre.trim()) || 0) + 1);
        }
        const top = (m: Map<string, any>) => [...m.values()].sort((a, b) => b.count - a.count || b.seconds - a.seconds).slice(0, 50);
        return { streams: rows.length + missing.length, minutes: Math.round(minutes), daysStreamed: days.size, uniqueTracks: tr.size, uniqueArtists: ar.size, uniqueAlbums: al.size, topTracks: top(tr), topArtists: top(ar), topAlbums: top(al), topGenres: [...ge.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name]) => ({ id: name, name })) };
      };
      const cur = plays.filter((r) => r.at >= from), prev = plays.filter((r) => r.at < from);
      const curMissing = missingPlays.filter((r) => r.at >= from), prevMissing = missingPlays.filter((r) => r.at < from);
      const perDay = new Map<number, { count: number; minutes: number }>();
      const byHour = new Array(24).fill(0), byHourSeconds = new Array(24).fill(0);
      for (const r of cur) {
        const d = dayStart(r.at); const e = perDay.get(d) || { count: 0, minutes: 0 }; const secs = (by.get(r.track_id)?.durationMs || 0) / 1000; e.count++; e.minutes += secs / 60; perDay.set(d, e);
        const h = new Date(r.at - tzo * 60000).getUTCHours(); byHour[h]++; byHourSeconds[h] += secs;
      }
      for (const r of curMissing) {
        const d = dayStart(r.at); const e = perDay.get(d) || { count: 0, minutes: 0 }; const secs = (r.duration_ms || 0) / 1000;
        e.count++; e.minutes += secs / 60; perDay.set(d, e);
        const h = new Date(r.at - tzo * 60000).getUTCHours(); byHour[h]++; byHourSeconds[h] += secs;
      }
      const dayKey = (t: number) => new Date(t - tzo * 60000).toISOString().slice(0, 10);
      const matchedTotal = scope === 'missing' ? 0 : (db.prepare('SELECT COUNT(*) n FROM plays WHERE user_id = ?').get(u) as any).n;
      const missingTotal = scope === 'library' ? 0 : (db.prepare('SELECT COUNT(*) n FROM unmatched_plays WHERE user_id = ?').get(u) as any).n;
      const { topTracks: _pt, topArtists: _pa, topAlbums: _pl, topGenres: _pg, ...prevStats } = stats(prev, prevMissing); void _pt; void _pa; void _pl; void _pg;
      return { connected: true, total: matchedTotal + missingTotal, sources: {}, ...stats(cur, curMissing), prev: from ? prevStats : null, byHour, byHourSeconds: byHourSeconds.map(Math.round), perDay: [...perDay.entries()].sort((a, b) => a[0] - b[0]).map(([d, e]) => ({ day: dayKey(d), count: e.count, minutes: Math.round(e.minutes) })) };
    }
    const limit = Math.min(500, Number(q.limit) || 100);
    const before = Number(q.before) || Number.MAX_SAFE_INTEGER;
    const scope = q.scope === 'missing' || q.scope === 'library' ? q.scope : 'all';
    const rows = scope === 'missing'
      ? db.prepare(`SELECT NULL AS track_id, at, client, title, artist, album, duration_ms, dedupe_key, 0 AS in_library
          FROM unmatched_plays WHERE user_id = ? AND at < ? ORDER BY at DESC LIMIT ?`).all(u, before, limit) as any[]
      : scope === 'library'
        ? db.prepare(`SELECT p.track_id, p.at, p.client, NULL AS title, NULL AS artist, NULL AS album, NULL AS duration_ms, NULL AS dedupe_key, 1 AS in_library
            FROM plays p WHERE p.user_id = ? AND p.at < ? ORDER BY p.at DESC LIMIT ?`).all(u, before, limit) as any[]
        : db.prepare(`SELECT p.track_id, p.at, p.client, NULL AS title, NULL AS artist, NULL AS album, NULL AS duration_ms, NULL AS dedupe_key, 1 AS in_library
            FROM plays p WHERE p.user_id = ? AND p.at < ?
            UNION ALL
            SELECT NULL AS track_id, at, client, title, artist, album, duration_ms, dedupe_key, 0 AS in_library
            FROM unmatched_plays WHERE user_id = ? AND at < ?
            ORDER BY at DESC LIMIT ?`).all(u, before, u, before, limit) as any[];
    const by = rowsOf(rows.filter((r) => r.track_id).map((r) => r.track_id));
    const items = rows.filter((r) => r.track_id && by.has(r.track_id)).map((r) => ({ at: r.at, client: r.client, track: by.get(r.track_id) }));
    const listens: any[] = [];
    for (const r of rows) {
      if (r.in_library) {
        const track = by.get(r.track_id); if (!track) continue;
        listens.push({ ts: r.at, id: track.id, title: track.title, artist: track.artist, artistId: track.artistIds[0] || null, album: track.album, albumId: track.albumId, seconds: Math.round(track.durationMs / 1000), inLibrary: true, src: r.client });
        continue;
      }
      listens.push({ ts: r.at, id: `missing:${r.at}:${r.title}:${r.artist}`, matchKey: r.dedupe_key, title: r.title, artist: r.artist, album: r.album, albumId: null, seconds: Math.round((r.duration_ms || 0) / 1000), inLibrary: false, src: r.client });
    }
    return { items, listens };
  });

  // --- prefs (a JSON blob per user, patched) ---
  app.get('/api/prefs', auth, async (req) => JSON.parse((db.prepare('SELECT json FROM prefs WHERE user_id = ?').get(uid(req)) as any)?.json ?? '{}'));
  app.patch('/api/prefs', auth, async (req, reply) => {
    if (typeof req.body !== 'object' || !req.body) return reply.code(400).send({ error: 'object required' });
    const cur = JSON.parse((db.prepare('SELECT json FROM prefs WHERE user_id = ?').get(uid(req)) as any)?.json ?? '{}');
    const next = { ...cur, ...(req.body as object) };
    if (Object.hasOwn(req.body as object, 'shareDefaults')) {
      try {
        const d = (req.body as any).shareDefaults;
        if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('shareDefaults must be an object');
        const expiryDays = Number(d.expiryDays);
        if (!Number.isInteger(expiryDays) || expiryDays < 1 || expiryDays > 3650) throw new Error('expiryDays must be between 1 and 3650');
        const maxPlays = d.maxPlays == null || d.maxPlays === '' ? null : Number(d.maxPlays);
        if (maxPlays !== null && (!Number.isSafeInteger(maxPlays) || maxPlays < 1 || maxPlays > 1000000)) throw new Error('maxPlays must be a positive integer');
        for (const key of ['allowDownload', 'allowOriginal', 'showSharedBy']) if (typeof d[key] !== 'boolean') throw new Error(`${key} must be a boolean`);
        next.shareDefaults = resolveShareDefaults({ ...d, maxPlays });
      } catch (e: any) { return reply.code(400).send({ error: e.message }); }
    }
    if (Object.hasOwn(next, 'shuffleAllSize')) (next as any).shuffleAllSize = shuffleSize((next as any).shuffleAllSize);
    const json = JSON.stringify(next);
    if (json.length > 64 * 1024) return reply.code(400).send({ error: 'prefs too large' });
    db.prepare('INSERT INTO prefs (user_id, json, updated) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET json = excluded.json, updated = excluded.updated').run(uid(req), json, Date.now());
    return next;
  });
}
