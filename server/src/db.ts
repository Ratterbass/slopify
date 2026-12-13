// One SQLite file in /data, WAL mode. Migrations are plain SQL steps
// applied in order; the schema version lives in the file.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, pass_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user', must_change_pw INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, last_seen INTEGER
  );
  CREATE TABLE tokens (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'web', created INTEGER NOT NULL, last_seen INTEGER
  );
  CREATE INDEX tokens_user ON tokens(user_id);
  CREATE TABLE artists (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_name TEXT NOT NULL, image_hash TEXT,
    track_count INTEGER NOT NULL DEFAULT 0, album_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX artists_sort ON artists(sort_name);
  CREATE TABLE albums (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, artist_id TEXT, artist TEXT NOT NULL, year INTEGER,
    dir TEXT NOT NULL, cover_hash TEXT, track_count INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL, sort_name TEXT NOT NULL
  );
  CREATE INDEX albums_sort ON albums(sort_name);
  CREATE INDEX albums_artist ON albums(artist_id);
  CREATE INDEX albums_added ON albums(added_at DESC);
  CREATE TABLE tracks (
    id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, mtime INTEGER NOT NULL, size INTEGER NOT NULL,
    title TEXT NOT NULL, artist TEXT NOT NULL, artists TEXT NOT NULL, artist_ids TEXT NOT NULL,
    album_id TEXT NOT NULL REFERENCES albums(id), album TEXT NOT NULL, album_artist TEXT NOT NULL,
    track_no INTEGER, disc_no INTEGER, year INTEGER, genres TEXT NOT NULL DEFAULT '[]',
    duration_ms INTEGER NOT NULL DEFAULT 0, codec TEXT, bitrate INTEGER, sample_rate INTEGER, channels INTEGER,
    fingerprint TEXT, mbid TEXT, identity_state TEXT NOT NULL DEFAULT 'unchecked', identity_score REAL NOT NULL DEFAULT 0,
    jf_id TEXT, added_at INTEGER NOT NULL
  );
  CREATE INDEX tracks_album ON tracks(album_id, disc_no, track_no);
  CREATE INDEX tracks_jf ON tracks(jf_id);
  CREATE INDEX tracks_added ON tracks(added_at DESC);
  CREATE VIRTUAL TABLE tracks_fts USING fts5(title, artist, album, content='tracks', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER tracks_ai AFTER INSERT ON tracks BEGIN INSERT INTO tracks_fts(rowid, title, artist, album) VALUES (new.rowid, new.title, new.artist, new.album); END;
  CREATE TRIGGER tracks_ad AFTER DELETE ON tracks BEGIN INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album) VALUES ('delete', old.rowid, old.title, old.artist, old.album); END;
  CREATE TRIGGER tracks_au AFTER UPDATE ON tracks BEGIN
    INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album) VALUES ('delete', old.rowid, old.title, old.artist, old.album);
    INSERT INTO tracks_fts(rowid, title, artist, album) VALUES (new.rowid, new.title, new.artist, new.album);
  END;
  CREATE TABLE lyrics (
    track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE, kind TEXT NOT NULL,
    lines TEXT NOT NULL, source TEXT NOT NULL, fetched_at INTEGER NOT NULL
  );
  CREATE TABLE artwork (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, src TEXT, width INTEGER, height INTEGER, created INTEGER NOT NULL);
  CREATE TABLE likes (user_id TEXT NOT NULL, track_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, track_id));
  CREATE INDEX likes_user_at ON likes(user_id, at DESC);
  CREATE TABLE playlists (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE playlist_tracks (playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE, pos INTEGER NOT NULL, track_id TEXT NOT NULL, added INTEGER NOT NULL, PRIMARY KEY (playlist_id, pos));
  CREATE TABLE plays (user_id TEXT NOT NULL, track_id TEXT NOT NULL, at INTEGER NOT NULL, client TEXT, PRIMARY KEY (user_id, at, track_id));
  CREATE INDEX plays_user_at ON plays(user_id, at DESC);
  CREATE TABLE prefs (user_id TEXT PRIMARY KEY, json TEXT NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE scans (id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER NOT NULL, finished INTEGER, files INTEGER NOT NULL DEFAULT 0, added INTEGER NOT NULL DEFAULT 0, changed INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, error TEXT);
  CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `,
  `
  CREATE TABLE enrich (
    track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    lyrics_state TEXT NOT NULL DEFAULT 'pending', lyrics_tries INTEGER NOT NULL DEFAULT 0, lyrics_next INTEGER NOT NULL DEFAULT 0,
    identity_tries INTEGER NOT NULL DEFAULT 0, identity_next INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX enrich_lyrics ON enrich(lyrics_state, lyrics_next);
  CREATE TABLE ext_cache (k TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL);
  `,
  `
  CREATE TABLE album_likes (user_id TEXT NOT NULL, album_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, album_id));
  ALTER TABLE playlists ADD COLUMN cover_hash TEXT;
  ALTER TABLE artists ADD COLUMN image_tries INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE tracks ADD COLUMN bit_depth INTEGER;
  `,
  `
  CREATE TABLE ai_pending (
    playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE, artist TEXT NOT NULL, title TEXT NOT NULL,
    release TEXT, requested INTEGER NOT NULL, PRIMARY KEY (playlist_id, artist, title)
  );
  `,
  `
  CREATE TABLE my_requests (
    user_id TEXT NOT NULL, mr_id INTEGER NOT NULL, album_id TEXT, artist TEXT, title TEXT,
    source TEXT NOT NULL, note TEXT, created INTEGER NOT NULL, PRIMARY KEY (user_id, mr_id)
  );
  `,
  `
  CREATE TABLE heads (track_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL);
  `,
  `
  CREATE TABLE song_cache (track_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, last_used INTEGER NOT NULL, added INTEGER NOT NULL);
  CREATE INDEX song_cache_used ON song_cache(last_used);
  `,
  `
  CREATE TABLE artist_follows (user_id TEXT NOT NULL, artist_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, artist_id));
  -- Follow used to go through the like endpoint and land in likes as a "song".
  INSERT OR IGNORE INTO artist_follows (user_id, artist_id, at) SELECT user_id, track_id, at FROM likes WHERE track_id IN (SELECT id FROM artists);
  DELETE FROM likes WHERE track_id IN (SELECT id FROM artists);
  `,
  `
  CREATE TABLE ingested (rel TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, at INTEGER NOT NULL);
  `,
  `
  ALTER TABLE albums ADD COLUMN cover_tries INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- Requests now live in Lidarr; the old rows pointed into the retired
  -- Music Requests queue, whose ids mean nothing (and would collide) here.
  DELETE FROM my_requests;
  ALTER TABLE my_requests RENAME COLUMN mr_id TO lidarr_id;
  `,
  `
  -- One canonical genre per album (genres.ts settles it: Deezer, then the
  -- file tags' vote, then the artist's other albums).
  ALTER TABLE albums ADD COLUMN genre TEXT;
  `,
  `
  -- The genre hubs and browse tiles count plays per track on every request;
  -- without this each count walked the whole plays table.
  CREATE INDEX plays_track ON plays(track_id);
  `,
  `
  -- What the lyric aligner decided per song (lyricsync.ts). lyrics_at is the
  -- lyrics row's fetched_at when it was checked: new lyrics mean a new check.
  -- original holds the lines it replaced, so every change can be undone.
  CREATE TABLE lyric_align (
    track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    state TEXT NOT NULL, score REAL, shift_ms INTEGER, lang TEXT,
    lyrics_at INTEGER NOT NULL, original TEXT, original_kind TEXT, original_source TEXT,
    error TEXT, checked_at INTEGER NOT NULL
  );
  CREATE INDEX lyric_align_state ON lyric_align(state);
  `,
  `
  -- Songs someone asked to Sync Lyrics on, worked through by the task.
  CREATE TABLE lyric_jobs (
    track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    user_id TEXT, state TEXT NOT NULL, result TEXT, requested INTEGER NOT NULL, finished INTEGER
  );
  CREATE INDEX lyric_jobs_state ON lyric_jobs(state, requested);
  `,
  `
  -- What a Sync Lyrics job is doing right now, for the app to show.
  ALTER TABLE lyric_jobs ADD COLUMN step TEXT;
  `,
  `
  -- A wide artist photo for the artist page banner (fanart), apart from the portrait.
  ALTER TABLE artists ADD COLUMN banner_hash TEXT;
  ALTER TABLE artists ADD COLUMN banner_tries INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- Every wanted album the download watcher has seen (downloads.ts): when it
  -- showed up, when it last gained a file, and if the watcher gave up on it,
  -- when and why. album_id is the release-group id the chores request by.
  CREATE TABLE download_watch (
    lidarr_id INTEGER PRIMARY KEY, album_id TEXT, first_seen INTEGER NOT NULL,
    done INTEGER NOT NULL DEFAULT 0, progress_at INTEGER NOT NULL, gave_up INTEGER, reason TEXT
  );
  CREATE INDEX download_watch_album ON download_watch(album_id);
  `,
  `
  -- The admin status counts (lyrics by kind, tracks by identity state) read
  -- the whole lyrics table (300+ MB of lyric text) on every call: ~4 s when
  -- it was not cached, the wait before Settings showed the admin section.
  CREATE INDEX lyrics_kind ON lyrics(kind);
  CREATE INDEX tracks_identity ON tracks(identity_state);
  `,
  `
  -- Spotify import: liked songs, playlist songs and saved albums the library
  -- did not have. Each is requested in Lidarr (state new -> requested, or
  -- notfound/failed) and put in its place by the scan that brings it in.
  -- kind like/playlist/album; for an album, title is the album's name.
  -- playlist_id '' unless kind = playlist; pos = its place in the playlist.
  CREATE TABLE spotify_pending (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, playlist_id TEXT NOT NULL DEFAULT '', pos INTEGER,
    at INTEGER NOT NULL, artist TEXT NOT NULL, title TEXT NOT NULL, album TEXT,
    state TEXT NOT NULL DEFAULT 'new', tries INTEGER NOT NULL DEFAULT 0, release TEXT, created INTEGER NOT NULL,
    UNIQUE (user_id, kind, playlist_id, artist, title)
  );
  CREATE INDEX spotify_pending_state ON spotify_pending(state);
  `,
  `
  -- Volume normalization (loudness.ts): each song's EBU R128 integrated
  -- loudness (LUFS) and true peak (dBTP), measured once. loudness_at is when
  -- it was tried; set with loudness NULL = ffmpeg could not measure it.
  -- Albums carry the figures for the album as a whole (album gain).
  ALTER TABLE tracks ADD COLUMN loudness REAL;
  ALTER TABLE tracks ADD COLUMN true_peak REAL;
  ALTER TABLE tracks ADD COLUMN loudness_at INTEGER;
  ALTER TABLE albums ADD COLUMN loudness REAL;
  ALTER TABLE albums ADD COLUMN true_peak REAL;
  CREATE INDEX tracks_loudness_at ON tracks(loudness_at);
  `,
  // 23: songs that left the library while someone had them (liked, in a
  // playlist, played), so a replacement landing later takes those back.
  `
  CREATE TABLE gone_tracks (id TEXT PRIMARY KEY, title TEXT NOT NULL, artist TEXT NOT NULL, album_id TEXT NOT NULL, duration_ms INTEGER NOT NULL, removed_at INTEGER NOT NULL);
  CREATE INDEX gone_tracks_title ON gone_tracks(title COLLATE NOCASE);
  `,
  // 24: the cover lookup gained a second source (iTunes) and a cleaner
  // query: every album that gave up gets its tries back.
  `UPDATE albums SET cover_tries = 0 WHERE cover_hash IS NULL;`,
  // 25 (audit 2026-10-21): a track that leaves without a replacement takes
  // its lyrics and alignment into gone_tracks (they cascade-deleted and
  // never came back); the search index is only touched by the columns it
  // holds (every loudness write re-indexed the song); the two tables the
  // retire pass scans per track get an index.
  `
  ALTER TABLE gone_tracks ADD COLUMN lyrics_json TEXT;
  ALTER TABLE gone_tracks ADD COLUMN align_json TEXT;
  CREATE INDEX IF NOT EXISTS likes_track ON likes(track_id);
  CREATE INDEX IF NOT EXISTS playlist_tracks_track ON playlist_tracks(track_id);
  DROP TRIGGER IF EXISTS tracks_au;
  CREATE TRIGGER tracks_au AFTER UPDATE OF title, artist, album ON tracks BEGIN
    INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album) VALUES ('delete', old.rowid, old.title, old.artist, old.album);
    INSERT INTO tracks_fts(rowid, title, artist, album) VALUES (new.rowid, new.title, new.artist, new.album);
  END;
  `,
  // 26: problem reports sent from Settings › Logs (reports.ts).
  `
  CREATE TABLE reports (
    id TEXT PRIMARY KEY, user_id TEXT, user_name TEXT NOT NULL, device TEXT NOT NULL,
    message TEXT NOT NULL, logs TEXT NOT NULL, info TEXT NOT NULL, version TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE INDEX reports_created ON reports(created);
  `,
  // 27: how each song went (playEvents.ts): how long it played, how far it
  // got and how it ended (ended / skipped / stopped). Plays only says that a
  // song played; this is what tells a skip from a favourite.
  `
  CREATE TABLE play_events (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, track_id TEXT NOT NULL, at INTEGER NOT NULL,
    ms_played INTEGER NOT NULL, end_ms INTEGER NOT NULL, duration_ms INTEGER, reason TEXT NOT NULL,
    shuffle TEXT, client TEXT
  );
  CREATE INDEX play_events_user_at ON play_events(user_id, at);
  `,
  // 28: songs checked by decoding the whole file (damage.ts): a length on
  // record that was wrong, or damage Upgrade to FLAC should replace first.
  `
  CREATE TABLE song_checks (
    track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, stored_ms INTEGER, decoded_ms INTEGER, error TEXT, checked_at INTEGER NOT NULL
  );
  `,
  // 29: a generated playlist remembers what it was asked for (Regenerate
  // starts from it) and the name it was given (a name the person chose
  // instead is kept when it regenerates).
  `
  ALTER TABLE playlists ADD COLUMN ai_prompt TEXT;
  ALTER TABLE playlists ADD COLUMN ai_name TEXT;
  `,
  // 30: Home's Daily Mixes, one per listener and artist, kept for the
  // listener's local day (dailymix.ts): the same songs all day, through a
  // restart, and new ones the next morning.
  `
  CREATE TABLE daily_mixes (
    user_id TEXT NOT NULL, artist_id TEXT NOT NULL, day TEXT NOT NULL, tzo INTEGER NOT NULL,
    track_ids TEXT NOT NULL, source TEXT NOT NULL, made INTEGER NOT NULL,
    PRIMARY KEY (user_id, artist_id)
  );
  `,
  // 31: when Soularr first searched a watched album. The give-up clock for
  // "nothing found" starts there, not when the album was queued: a big batch
  // sits in line for many hours before its first search.
  `
  ALTER TABLE download_watch ADD COLUMN searched_at INTEGER;
  `,
  // 32: when the watcher handed an album Soulseek could not find to Lidarr's
  // own indexers (torrents, usenet) instead of giving up on it.
  `
  ALTER TABLE download_watch ADD COLUMN fallback_at INTEGER;
  `,
  // 33: Your Library's folders and order, per account (libraryLayout.ts):
  // the order people dragged into (it was prefs.libraryOrder) moves here.
  `
  CREATE TABLE library_folders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
  CREATE INDEX library_folders_user ON library_folders(user_id);
  -- folder_id NULL: at the top of Your Library. A folder's own place is its
  -- row here (item_id = the folder's id, always at the top).
  CREATE TABLE library_order (user_id TEXT NOT NULL, item_id TEXT NOT NULL, folder_id TEXT, pos INTEGER NOT NULL, PRIMARY KEY (user_id, item_id));
  INSERT OR IGNORE INTO library_order (user_id, item_id, folder_id, pos)
    SELECT p.user_id, j.value, NULL, CAST(j.key AS INTEGER) FROM prefs p, json_each(p.json, '$.libraryOrder') j
    WHERE json_valid(p.json) AND json_type(p.json, '$.libraryOrder') = 'array' AND j.type = 'text';
  `,
  // 34: a folder can have a picture of its own (uploaded, like a playlist's).
  `
  ALTER TABLE library_folders ADD COLUMN cover_hash TEXT;
  `,
  // 35: Go to radio's playlists (radio.ts): one per listener and seed (an
  // artist, song, album or playlist), its songs kept until it is refreshed.
  `
  CREATE TABLE radios (
    user_id TEXT NOT NULL, seed_id TEXT NOT NULL, kind TEXT NOT NULL,
    track_ids TEXT NOT NULL, source TEXT NOT NULL, made INTEGER NOT NULL,
    PRIMARY KEY (user_id, seed_id)
  );
  `,
  // 36: what a play was picked from (playsrc.ts): 'album:<id>', 'playlist:<id>'
  // or 'artist:<id>' when the listener chose that and the song is part of it,
  // NULL for what followed by itself (autoplay, a mix, radio). Home's
  // shortcuts are the latest of these.
  `
  ALTER TABLE plays ADD COLUMN src TEXT;
  CREATE INDEX plays_user_src ON plays(user_id, src, at) WHERE src IS NOT NULL;
  `,
  // 37: playlists made for each listener from a theme (madeforyou.ts: Rock
  // Classics, Chill Vibes, 90s Hits, Christmas Hits, This Is <artist>),
  // rebuilt daily; and what the brain made of each artist photo (photo or
  // album cover, the cut-out person) for their covers.
  `
  CREATE TABLE made_playlists (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    theme TEXT NOT NULL, day TEXT NOT NULL, built INTEGER NOT NULL,
    track_ids TEXT NOT NULL, artists TEXT NOT NULL DEFAULT '[]', art TEXT,
    PRIMARY KEY (user_id, theme)
  );
  CREATE TABLE artist_photos (
    image_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, photo REAL NOT NULL, cutout INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL
  );
  `,
  // 38: single songs fetched from Soulseek without Lidarr (songfetch.ts):
  // chart songs and pulled playlists'; and the charts and pulled playlists
  // themselves (charts.ts).
  `
  CREATE TABLE song_wants (
    id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE,
    artist TEXT NOT NULL, title TEXT NOT NULL, album TEXT, duration_s INTEGER,
    source TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'wanted', tries INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0,
    peer TEXT, file TEXT, size INTEGER, started INTEGER,
    added INTEGER NOT NULL, done INTEGER, track_id TEXT, note TEXT
  );
  CREATE INDEX song_wants_line ON song_wants(state, priority DESC, added);
  CREATE TABLE charts (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, fetched INTEGER NOT NULL, entries TEXT NOT NULL, art TEXT
  );
  CREATE TABLE pulled_playlists (
    ref TEXT PRIMARY KEY, name TEXT, added INTEGER NOT NULL, pulled INTEGER, songs INTEGER, error TEXT
  );
  `,
  // 39: Last.fm authorizations stay on the server and belong to one Slopify account.
  `
  CREATE TABLE lastfm_sessions (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    username TEXT NOT NULL, session_key TEXT NOT NULL, api_key TEXT NOT NULL
  );
  `,
  // 40: Koito API keys are private per-Slopify-account credentials.
  `
  CREATE TABLE koito_tokens (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL
  );
  `,
  // 41: expiring, scoped public shares. Play sessions make play accounting
  // idempotent across retries, seeks, and media range requests.
  `
  CREATE TABLE shares (
    id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    token TEXT NOT NULL UNIQUE, resource_type TEXT NOT NULL CHECK(resource_type IN ('track','album','playlist')),
    resource_id TEXT NOT NULL, description TEXT, expires_at INTEGER NOT NULL,
    allow_download INTEGER NOT NULL DEFAULT 0, allow_original INTEGER NOT NULL DEFAULT 0,
    password_hash TEXT, max_plays INTEGER, play_count INTEGER NOT NULL DEFAULT 0,
    view_count INTEGER NOT NULL DEFAULT 0, last_accessed_at INTEGER, revoked_at INTEGER
  );
  CREATE INDEX shares_token ON shares(token);
  CREATE INDEX shares_owner ON shares(owner_user_id, created_at DESC);
  CREATE INDEX shares_expiry ON shares(expires_at, revoked_at);
  CREATE TABLE share_play_sessions (
    id TEXT PRIMARY KEY, share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    track_id TEXT NOT NULL, created_at INTEGER NOT NULL, ip_key TEXT NOT NULL
  );
  CREATE INDEX share_play_sessions_share ON share_play_sessions(share_id, created_at);
  `,
  // 42: metadata for MusicBrainz lookups and cached platform resolution.
  `
  ALTER TABLE tracks ADD COLUMN release_mbid TEXT;
  ALTER TABLE tracks ADD COLUMN release_group_mbid TEXT;
  ALTER TABLE tracks ADD COLUMN isrc TEXT;
  ALTER TABLE tracks ADD COLUMN share_ids_scanned INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE share_link_cache (cache_key TEXT PRIMARY KEY, json TEXT NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE INDEX share_link_cache_expiry ON share_link_cache(expires_at);
  `,
  // 43: external identities, single-use OIDC flow tickets, and security audit events.
  `
  CREATE TABLE user_identities (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    issuer TEXT NOT NULL, subject TEXT NOT NULL, email TEXT, created_at INTEGER NOT NULL, last_login_at INTEGER NOT NULL,
    UNIQUE (issuer, subject)
  );
  CREATE INDEX user_identities_user ON user_identities(user_id);
  ALTER TABLE users ADD COLUMN local_password INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE oidc_transactions (
    state TEXT PRIMARY KEY, nonce TEXT NOT NULL, verifier TEXT NOT NULL, intent TEXT NOT NULL,
    user_id TEXT, return_to TEXT NOT NULL, browser_hash TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE oidc_tickets (
    ticket_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT NOT NULL, kind TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor_id TEXT, actor_name TEXT,
    event TEXT NOT NULL, target TEXT, ip TEXT, details TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX audit_events_at ON audit_events(at DESC);
  `,
  // 44: allow native OIDC callbacks without a browser cookie jar.
  `ALTER TABLE oidc_transactions ADD COLUMN native_device TEXT;`,
  // 45: offline clients can upload idempotent, backdated play sessions. Keep
  // the existing event rows and history API intact for older clients.
  `ALTER TABLE play_events ADD COLUMN client_event_id TEXT;
   ALTER TABLE play_events ADD COLUMN received_at INTEGER;
   ALTER TABLE play_events ADD COLUMN scrobble_eligible INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE play_events ADD COLUMN metadata_json TEXT;
   ALTER TABLE play_events ADD COLUMN context_id TEXT;
   CREATE UNIQUE INDEX play_events_client_id ON play_events(user_id, client_event_id) WHERE client_event_id IS NOT NULL;`,
  // 46: bind native OIDC exchange tickets to a verifier held by the initiating app.
  `ALTER TABLE oidc_transactions ADD COLUMN native_challenge TEXT;
   ALTER TABLE oidc_tickets ADD COLUMN client_challenge TEXT;`,
  // 47: preserve MusicBrainz artist identities from library tags and providers.
  `ALTER TABLE artists ADD COLUMN mbid TEXT;
   ALTER TABLE tracks ADD COLUMN artist_mbids_scanned INTEGER NOT NULL DEFAULT 0;
   CREATE UNIQUE INDEX artists_mbid ON artists(mbid) WHERE mbid IS NOT NULL;
   CREATE TABLE artist_external_ids (
     artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
     provider TEXT NOT NULL, external_id TEXT NOT NULL,
     match_status TEXT NOT NULL DEFAULT 'matched' CHECK(match_status IN ('matched','ambiguous','not_found','manual')),
     confidence REAL NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
     PRIMARY KEY (artist_id, provider), UNIQUE (provider, external_id)
   );
   CREATE INDEX artist_external_ids_provider ON artist_external_ids(provider, external_id);`,
  // 48: licensed, attributable artist profile snapshots.
  `CREATE TABLE artist_profiles (
     artist_id TEXT PRIMARY KEY REFERENCES artists(id) ON DELETE CASCADE,
     mbid TEXT, bio TEXT, bio_language TEXT, bio_source TEXT, bio_license TEXT,
     area TEXT, formed TEXT, ended TEXT, genres_json TEXT NOT NULL DEFAULT '[]',
     links_json TEXT NOT NULL DEFAULT '[]', image_hash TEXT, image_source TEXT,
     image_license TEXT, attribution TEXT, fetched_at INTEGER, expires_at INTEGER,
     match_status TEXT NOT NULL DEFAULT 'not_found'
   );`,
  // 49: private concert preferences and per-user artist mutes.
  `CREATE TABLE artist_tour_settings (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE artist_tour_mutes (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, PRIMARY KEY(user_id, artist_id));`,
  // 50: provider event cache; only authenticated library endpoints expose it.
  `CREATE TABLE tour_events (
     provider TEXT NOT NULL, provider_event_id TEXT NOT NULL, artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
     starts_at TEXT NOT NULL, timezone TEXT, venue TEXT NOT NULL, city TEXT, region TEXT, country TEXT,
     latitude REAL, longitude REAL, status TEXT NOT NULL DEFAULT 'unknown', ticket_links_json TEXT NOT NULL DEFAULT '[]',
     event_url TEXT NOT NULL, attribution TEXT NOT NULL, fetched_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
     PRIMARY KEY(provider, provider_event_id, artist_id)
   );
   CREATE INDEX tour_events_artist_date ON tour_events(artist_id, starts_at);`,
  // 51: retain valid imported listens even when their tracks are not in the library.
  `CREATE TABLE unmatched_plays (
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     at INTEGER NOT NULL, dedupe_key TEXT NOT NULL,
     title TEXT NOT NULL, artist TEXT NOT NULL, album TEXT,
     duration_ms INTEGER NOT NULL DEFAULT 0, client TEXT,
     recording_mbid TEXT, release_mbid TEXT,
     artist_names_json TEXT NOT NULL DEFAULT '[]', artist_mbids_json TEXT NOT NULL DEFAULT '[]',
     PRIMARY KEY(user_id, at, dedupe_key)
   );
   CREATE INDEX unmatched_plays_user_at ON unmatched_plays(user_id, at DESC);`,
  // 52: promote previously unmatched imports in bounded chunks after rescans.
  `CREATE TABLE history_reconcile (
     user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     library_version TEXT NOT NULL, cursor_at INTEGER NOT NULL DEFAULT -1,
     cursor_key TEXT NOT NULL DEFAULT '', complete INTEGER NOT NULL DEFAULT 0
   );`,
  // 53: efficiently promote listens as soon as matching tracks are imported.
  `CREATE INDEX unmatched_plays_match_key ON unmatched_plays(dedupe_key, user_id, at);`,
  // 54: preserve optional genre tags supplied by history exports.
  `ALTER TABLE unmatched_plays ADD COLUMN genres_json TEXT NOT NULL DEFAULT '[]';`,
];

export type DB = Database.Database;

export function openDb(dataDir: string): DB {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'slopify.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  const v = db.pragma('user_version', { simple: true }) as number;
  // A database from a newer Slopify: this build does not know its shape and
  // would fail on odd requests, or write rows the newer one does not expect.
  if (v > MIGRATIONS.length) throw new Error(`this database is from a newer Slopify (schema ${v}; this build knows ${MIGRATIONS.length}). Upgrade the image, or restore the backup taken before the upgrade.`);
  for (let i = v; i < MIGRATIONS.length; i++) {
    // Each step lands with its version bump or not at all: a crash between
    // exec and the bump used to re-run the half-applied step on the next
    // start ("table already exists") and brick startup. DDL is transactional
    // in SQLite, so db.exec inside the transaction is fine.
    db.transaction(() => { db.exec(MIGRATIONS[i]); db.pragma(`user_version = ${i + 1}`); })();
  }
  return db;
}

export function libraryVersion(db: DB): string {
  return (db.prepare('SELECT v FROM kv WHERE k = ?').get('library_version') as { v: string } | undefined)?.v ?? '0';
}
export function bumpLibraryVersion(db: DB): string {
  const v = String(Date.now());
  db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('library_version', v);
  return v;
}
