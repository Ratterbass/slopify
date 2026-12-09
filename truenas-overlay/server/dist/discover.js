import { z } from 'zod';
import { recordRequest, givenUp } from './downloads.js';
import { normTitle as songTitle } from './lyricsources.js';
const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// A library "Deluxe" satisfies a plain catalog title, but a catalog
// "(Drumless Edition)" is only present if that exact edition is.
const normTitle = (t) => norm(String(t || '').replace(/\s*[([](deluxe|expanded|remaster(ed)?|edition|version|bonus|anniversary|explicit|clean|drumless|feat\.?|ft\.?)[^)\]]*[)\]]/gi, '').replace(/\s*-\s*(single|ep)$/i, ''));
const qualified = (t) => normTitle(t) !== norm(t);
// One in-memory cache for everything here: the sources are slow (Lidarr's
// metadata proxy takes seconds per artist) and change rarely.
const cache = new Map();
const cached = (k, ttl) => { const e = cache.get(k); return e && Date.now() - e.at < ttl ? e.v : null; };
const remember = (k, v) => { cache.set(k, { at: Date.now(), v }); return v; };
const libraryAlbums = (db, artistId) => db.prepare('SELECT id, name, year, track_count FROM albums WHERE artist_id = ?').all(artistId);
// Albums the artist is credited on in any track, not only those filed under
// them: a collaboration stored under a combined album artist ("Porter
// Robinson; League of Legends") is still theirs. Own albums last, so they
// win a title clash in the matcher's map.
// The credits come from one pass over the tracks table, kept while the
// library is unchanged (count and newest row as the key, re-checked at most
// every 10 s): the per-artist LIKE scan it replaced cost 25 ms over 140k
// tracks, and the Downloads page ran it for each of 500 albums per poll.
let credited = null;
const creditedIndex = (db) => {
    const now = Date.now();
    if (credited && now - credited.at < 10000)
        return credited.v;
    const key = JSON.stringify(db.prepare('SELECT COUNT(*) n, MAX(added_at) a, MAX(mtime) m FROM tracks').get());
    if (credited && credited.key === key) {
        credited.at = now;
        return credited.v;
    }
    const albums = new Map();
    for (const a of db.prepare('SELECT id, name, year, track_count, artist_id FROM albums').all())
        albums.set(a.id, a);
    const v = new Map();
    const seen = new Map();
    for (const t of db.prepare('SELECT album_id, artist_ids FROM tracks').all()) {
        const al = albums.get(t.album_id);
        if (!al)
            continue;
        let ids;
        try {
            ids = JSON.parse(t.artist_ids || '[]');
        }
        catch {
            continue;
        }
        if (!Array.isArray(ids))
            continue;
        for (const id of ids) {
            if (typeof id !== 'string' || id === al.artist_id)
                continue;
            let s = seen.get(id);
            if (!s) {
                s = new Set();
                seen.set(id, s);
                v.set(id, []);
            }
            if (s.has(al.id))
                continue;
            s.add(al.id);
            v.get(id).push({ id: al.id, name: al.name, year: al.year, track_count: al.track_count });
        }
    }
    credited = { key, at: now, v };
    return v;
};
const creditedAlbums = (db, artistId) => [
    ...(creditedIndex(db).get(artistId) || []),
    ...libraryAlbums(db, artistId),
];
const matcher = (albums) => {
    const exact = new Map(albums.map((a) => [norm(a.name), a]));
    const base = new Map(albums.map((a) => [normTitle(a.name), a]));
    return (title) => exact.get(norm(title)) || (!qualified(title) ? base.get(normTitle(title)) : null) || null;
};
const firstArtist = (artist) => String(artist || '').split(',')[0].trim();
const artistByName = (db, name) => db.prepare('SELECT id, name FROM artists WHERE name = ? COLLATE NOCASE').get(name);
// The library album a catalog release is, if the library has it (matched
// through its first credited artist, as everywhere on these pages).
export function releaseInLibrary(db, artist, title) {
    const a = artistByName(db, firstArtist(artist));
    return a ? matcher(creditedAlbums(db, a.id))(title) : null;
}
// Deezer's related artists (up to 40) that this library has, cached a day.
// Shared by the artist page and generated playlists (where they bring in
// artists the listener has never played).
export async function similarInLibrary(db, a, o = {}) {
    const hit = cached(`similar:${a.id}`, 24 * 60 * 60 * 1000);
    if (hit)
        return hit;
    const f = o.fetcher || fetch;
    const json = (url) => f(url, { signal: AbortSignal.timeout(8000) }).then(async (r) => { if (!r.ok)
        throw new Error(`${url.split('?')[0]} ${r.status}`); return r.json(); });
    const out = [];
    try {
        const s = await json(`https://api.deezer.com/search/artist?q=${encodeURIComponent(a.name)}&limit=5`);
        const dz = (s.data || []).find((x) => norm(x.name) === norm(a.name)) || (s.data || [])[0];
        if (dz) {
            const rel = await json(`https://api.deezer.com/artist/${dz.id}/related?limit=40`);
            const byName = db.prepare('SELECT id, name FROM artists WHERE name = ? COLLATE NOCASE');
            for (const r of rel.data || []) {
                const h = byName.get(r.name);
                if (h && h.id !== a.id)
                    out.push({ id: h.id, name: h.name });
            }
        }
    }
    catch (e) {
        o.log?.(`similar ${a.name}: ${e.message}`);
        return out;
    }
    return remember(`similar:${a.id}`, out);
}
// ListenBrainz's similar artists (from what people play in one sitting, its
// labs API), keyed by the artist's MusicBrainz id found by exact name; only
// the ones this library has, best first, cached a week. [] when offline or
// unknown (a failure is not cached).
const LB_SIMILAR = 'https://labs.api.listenbrainz.org/similar-artists/json';
const LB_ALGO = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';
const WEEK = 7 * 24 * 60 * 60 * 1000;
export async function lbSimilarInLibrary(db, a, o = {}) {
    const hit = cached(`lbsimilar:${a.id}`, WEEK);
    if (hit)
        return hit;
    const f = o.fetcher || fetch;
    const json = (url) => f(url, { headers: { 'User-Agent': MB_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) })
        .then(async (r) => { if (!r.ok)
        throw new Error(`${url.split('?')[0]} ${r.status}`); return r.json(); });
    try {
        let mbid = cached(`mbid:${a.id}`, WEEK);
        if (mbid === null) {
            const mb = await json(`https://musicbrainz.org/ws/2/artist?query=${encodeURIComponent(`artist:"${a.name.replace(/"/g, '')}"`)}&limit=5&fmt=json`);
            const best = (mb.artists || []).filter((x) => norm(x.name) === norm(a.name)).sort((x, y) => (y.score || 0) - (x.score || 0))[0];
            mbid = remember(`mbid:${a.id}`, typeof best?.id === 'string' ? best.id : '');
        }
        if (!mbid)
            return remember(`lbsimilar:${a.id}`, []);
        const rows = await json(`${LB_SIMILAR}?artist_mbids=${encodeURIComponent(mbid)}&algorithm=${LB_ALGO}`);
        const byName = db.prepare('SELECT id, name FROM artists WHERE name = ? COLLATE NOCASE');
        const out = [];
        const seen = new Set([a.id]);
        for (const r of (Array.isArray(rows) ? rows : []).sort((x, y) => (Number(y.score) || 0) - (Number(x.score) || 0))) {
            const h = typeof r?.name === 'string' ? byName.get(r.name) : undefined;
            if (h && !seen.has(h.id)) {
                seen.add(h.id);
                out.push({ id: h.id, name: h.name });
            }
        }
        return remember(`lbsimilar:${a.id}`, out);
    }
    catch (e) {
        o.log?.(`lb similar ${a.name}: ${e.message}`);
        return [];
    }
}
// Artists like this one that the library has, for radio: ListenBrainz's and
// Deezer's lists taken in turn (LB first: real listening sessions), each
// artist once. Either one alone when the other has nothing.
export async function relatedInLibrary(db, a, o = {}) {
    const [lb, dz] = await Promise.all([lbSimilarInLibrary(db, a, o).catch(() => []), similarInLibrary(db, a, o).catch(() => [])]);
    const out = [];
    const seen = new Set([a.id]);
    for (let i = 0; i < Math.max(lb.length, dz.length); i++) {
        for (const r of [lb[i], dz[i]])
            if (r && !seen.has(r.id)) {
                seen.add(r.id);
                out.push(r);
            }
    }
    return out;
}
// An artist's songs in the order people actually play them: worldwide listen
// counts from ListenBrainz (their open listening data, keyed by the artist's
// MusicBrainz id, found by exact name; both cached a week), one row per song
// title (a remix or live take is its own title), then everything else of
// theirs by plays on this server, then by title. Without an answer (offline,
// an artist they do not know) it is this server's plays alone. No keys needed.
const MB_UA = 'Slopify/0.1 (self-hosted music server; https://github.com/lukasbaxter/slopify)';
export async function popularOrder(db, a, o = {}) {
    const rows = db.prepare('SELECT t.id, t.title, t.album_id, al.artist_id FROM tracks t JOIN albums al ON al.id = t.album_id WHERE t.artist_ids LIKE ?').all(`%"${a.id}"%`);
    if (!rows.length)
        return [];
    const plays = new Map();
    for (let i = 0; i < rows.length; i += 400) {
        const ids = rows.slice(i, i + 400).map((r) => r.id);
        for (const p of db.prepare(`SELECT track_id, COUNT(*) n FROM plays WHERE track_id IN (${ids.map(() => '?').join(',')}) GROUP BY track_id`).all(...ids))
            plays.set(p.track_id, p.n);
    }
    // Within one title: the artist's own release first, then the most played.
    const better = (x, y) => Number(y.artist_id === a.id) - Number(x.artist_id === a.id) || (plays.get(y.id) || 0) - (plays.get(x.id) || 0);
    let listens = cached(`listens:${a.id}`, 7 * 24 * 60 * 60 * 1000);
    if (!listens) {
        const f = o.fetcher || fetch;
        const json = (url) => f(url, { headers: { 'User-Agent': MB_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) })
            .then(async (r) => { if (!r.ok)
            throw new Error(`${url.split('?')[0]} ${r.status}`); return r.json(); });
        try {
            const mb = await json(`https://musicbrainz.org/ws/2/artist?query=${encodeURIComponent(`artist:"${a.name.replace(/"/g, '')}"`)}&limit=5&fmt=json`);
            const artist = (mb.artists || []).filter((x) => norm(x.name) === norm(a.name)).sort((x, y) => (y.score || 0) - (x.score || 0))[0];
            const out = {};
            if (artist?.id) {
                const top = await json(`https://api.listenbrainz.org/1/popularity/top-recordings-for-artist/${artist.id}`);
                for (const r of Array.isArray(top) ? top : []) {
                    const t = songTitle(r.recording_name || '');
                    if (t)
                        out[t] = Math.max(out[t] || 0, Number(r.total_listen_count) || 0);
                }
            }
            listens = remember(`listens:${a.id}`, out);
        }
        catch (e) {
            o.log?.(`popular ${a.name}: ${e.message}`);
            listens = {};
        }
    }
    const byTitle = new Map();
    for (const r of rows) {
        const k = songTitle(r.title);
        byTitle.set(k, [...(byTitle.get(k) || []), r]);
    }
    const known = [...byTitle.keys()].filter((t) => (listens[t] || 0) > 0).sort((x, y) => listens[y] - listens[x]);
    const out = [];
    const taken = new Set();
    for (const title of known) {
        const group = byTitle.get(title);
        out.push(group.slice().sort(better)[0].id);
        for (const r of group)
            taken.add(r.id);
    }
    const rest = rows.filter((r) => !out.includes(r.id))
        .sort((x, y) => (plays.get(y.id) || 0) - (plays.get(x.id) || 0) || Number(taken.has(x.id)) - Number(taken.has(y.id)) || x.title.localeCompare(y.title));
    return [...out, ...rest.map((r) => r.id)];
}
// Release Radar's artists for one person, strongest first: followed, then
// how many of their songs and albums are liked, then plays in the last half
// year. Album artists, like the rest of the library.
export const RADAR_PER_USER = 60;
const RADAR_TYPES = new Set(['album', 'ep', 'single']);
export function radarArtists(db, uid, now = Date.now()) {
    return db.prepare(`SELECT a.id, a.name, SUM(w) score FROM (
      SELECT artist_id id, 100 w FROM artist_follows WHERE user_id = ?
      UNION ALL SELECT al.artist_id, 10 FROM album_likes l JOIN albums al ON al.id = l.album_id WHERE l.user_id = ?
      UNION ALL SELECT al.artist_id, 3 FROM likes l JOIN tracks t ON t.id = l.track_id JOIN albums al ON al.id = t.album_id WHERE l.user_id = ?
      UNION ALL SELECT al.artist_id, 1 FROM plays p JOIN tracks t ON t.id = p.track_id JOIN albums al ON al.id = t.album_id WHERE p.user_id = ? AND p.at > ?
    ) x JOIN artists a ON a.id = x.id
    WHERE a.name NOT IN ('Various Artists', 'Unknown Artist', '')
    GROUP BY a.id ORDER BY score DESC LIMIT ?`).all(uid, uid, uid, uid, now - 180 * 86400000, RADAR_PER_USER);
}
export function registerDiscover(app, db, opts = {}) {
    const auth = { preHandler: app.requireUser };
    const log = opts.log || (() => { });
    const fetcher = opts.fetcher || fetch;
    const lidarr = opts.lidarr?.enabled ? opts.lidarr : null;
    const requestStatuses = async () => lidarr ? lidarr.statuses().catch(() => new Map()) : new Map();
    // 'queued' | 'downloading' | 'failed' from Lidarr; an album with files is
    // simply in the library (or seconds from it, through the import webhook).
    const stateOf = (e) => e?.status ?? null;
    async function discography(artistId, name) {
        // Only Lidarr's answer is cached: what the library has and each request's
        // state are read fresh, so an album that just landed turns playable.
        const upstream = async () => {
            const hit = cached(`discog:${artistId}`, 30 * 60 * 1000);
            if (hit)
                return hit;
            const r = lidarr ? await lidarr.discography(name).catch((e) => { log(`discography ${name}: ${e.message}`); return { artist: null, releases: [] }; }) : { artist: null, releases: [] };
            // Nothing from upstream is not worth remembering for half an hour.
            return r.releases?.length ? remember(`discog:${artistId}`, r) : r;
        };
        const lib = libraryAlbums(db, artistId);
        const [known, status] = await Promise.all([upstream(), requestStatuses()]);
        const have = matcher(creditedAlbums(db, artistId));
        const releases = (known.releases || []).map((r) => {
            const local = have(r.title);
            return { ...r, inLibrary: local ? local.id : null, localName: local?.name || null, requestStatus: stateOf(status.get(r.album_id)) };
        });
        // Library albums the catalog does not list (bootlegs, compilations) still belong on the page.
        const listed = new Set(releases.filter((r) => r.inLibrary).map((r) => r.inLibrary));
        const extra = lib.filter((a) => !listed.has(a.id)).map((a) => ({ album_id: null, title: a.name, rtype: 'Album', year: a.year ? String(a.year) : '', date: a.year ? String(a.year) : '', image: null, total_tracks: a.track_count, inLibrary: a.id, localName: a.name, requestStatus: null }));
        return { artist: known.artist || null, releases: [...releases, ...extra] };
    }
    app.get('/api/discography/:id', auth, async (req, reply) => {
        const id = req.params.id;
        const a = db.prepare('SELECT id, name FROM artists WHERE id = ?').get(id);
        if (!a)
            return reply.code(404).send({ error: 'no such artist' });
        return discography(a.id, a.name);
    });
    // "Fans also like": Deezer's related artists that the library has. Cached a day.
    app.get('/api/artists/:id/popular', auth, async (req, reply) => {
        const a = db.prepare('SELECT id, name FROM artists WHERE id = ?').get(req.params.id);
        if (!a)
            return reply.code(404).send({ error: 'no such artist' });
        return { ids: await popularOrder(db, a, { fetcher, log }) };
    });
    app.get('/api/similar/:id', auth, async (req, reply) => {
        const id = req.params.id;
        const a = db.prepare('SELECT id, name FROM artists WHERE id = ?').get(id);
        if (!a)
            return reply.code(404).send({ error: 'no such artist' });
        return { artists: (await similarInLibrary(db, a, { fetcher, log })).slice(0, 12) };
    });
    // Request an album: monitor it in Lidarr; whatever watches the wanted
    // list downloads it into this library.
    const Request = z.object({ album_id: z.string().min(1) });
    app.post('/api/requests', auth, async (req, reply) => {
        if (!lidarr)
            return reply.code(503).send({ error: 'Requests are not set up on this server (LIDARR_URL / LIDARR_API_KEY)' });
        const body = Request.safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({ error: 'album_id required' });
        let r;
        try {
            r = await lidarr.request(body.data.album_id);
        }
        catch (e) {
            return reply.code(502).send({ error: e.message });
        }
        recordRequest(db, req.user.id, r, 'request');
        log(`request ${body.data.album_id}: ${r.status}${r.artist ? ` ${r.artist} - ${r.title}` : ''}`);
        return r;
    });
    // Every album Lidarr's metadata knows for a query, each flagged with the
    // library album it matches (so the app opens it) or its request state (so
    // it offers "Request").
    app.get('/api/gsearch', auth, async (req) => {
        const q = String(req.query.q || '').trim();
        if (!q || !lidarr)
            return { albums: [], artists: [] };
        // Only Lidarr's results are cached; library and request flags are fresh.
        const key = `gsearch:${norm(q)}`;
        const upstream = async () => cached(key, 10 * 60 * 1000) || remember(key, await lidarr.search(q));
        const [results, status] = await Promise.all([upstream(), requestStatuses()]);
        const first = (r) => firstArtist(r.artist);
        const byArtist = new Map();
        for (const name of new Set(results.map(first))) {
            const art = artistByName(db, name);
            byArtist.set(norm(name), { artist: art || null, have: art ? matcher(creditedAlbums(db, art.id)) : () => null });
        }
        const albums = results.map((r) => {
            const lib = byArtist.get(norm(first(r)));
            const have = lib?.have(r.title)?.id || null;
            return { ...r, inLibrary: have, artistId: lib?.artist?.id || null, requestStatus: stateOf(status.get(r.album_id)) };
        });
        const artists = [...byArtist.entries()].map(([k, v]) => ({ name: results.find((r) => norm(first(r)) === k) ? first(results.find((r) => norm(first(r)) === k)) : null, id: v.artist?.id || null })).filter((a) => a.name);
        return { albums, artists };
    });
    // Release Radar: new albums, EPs and singles (last 90 days) from the
    // artists each person likes, fetched when the library lacks them and shown
    // once they are here: followed, liked songs and albums, and played
    // a lot. Building it takes a round trip through Lidarr per artist
    // (minutes), so nobody waits for that: one list covering every account's
    // artists is kept in the database, a look answers from it at once filtered
    // to the asker's artists, and it is rebuilt in the background when it gets
    // old, and at start so a restart costs nothing. Only the raw releases are
    // kept: library presence and request state change by the minute, so they
    // are flagged fresh on every look.
    const RADAR_TTL = 6 * 60 * 60 * 1000;
    // A rebuild walks every liked artist through Lidarr, four at a time.
    // While Lidarr is busy (its daily library rescan: 20 s for every answer
    // that holds albums) that kept four of its cores pinned for hours, its
    // imports waiting behind it; and a rebuild that came to nothing was begun
    // again at the next look at Home. So: a rebuild stops once Lidarr keeps
    // answering slowly, the kept list stays, and the next try waits an hour.
    const RADAR_SLOW_MS = 8000;
    const RADAR_SLOW_LIMIT = 6;
    const RADAR_RETRY_MS = 60 * 60 * 1000;
    let radarTriedAt = 0;
    const radarSaved = () => {
        const row = db.prepare("SELECT v FROM kv WHERE k = 'radar'").get();
        try {
            return row ? JSON.parse(row.v) : null;
        }
        catch {
            return null;
        }
    };
    let radarBuild = null;
    const buildRadar = () => radarBuild ??= (async () => {
        radarTriedAt = Date.now();
        let slow = 0, busy = false;
        // Everyone with any listening or likes (deleted accounts' rows go with them).
        const users = db.prepare('SELECT user_id id FROM plays UNION SELECT user_id FROM likes UNION SELECT user_id FROM album_likes UNION SELECT user_id FROM artist_follows').all().map((u) => u.id);
        const byId = new Map();
        for (const u of users)
            for (const a of radarArtists(db, u))
                byId.set(a.id, a);
        const top = [...byId.values()];
        const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
        const today = new Date().toISOString().slice(0, 10);
        const out = [];
        let failed = 0;
        // A few at a time: each discography is a round trip through Lidarr.
        const queue = [...top];
        await Promise.all(Array.from({ length: 4 }, async () => {
            while (queue.length) {
                const a = queue.shift();
                const began = Date.now();
                try {
                    const d = await discography(a.id, a.name);
                    if (!d.artist)
                        failed++; // discography() turns a Lidarr error into no artist
                    for (const rel of d.releases) {
                        if (!rel.album_id || !rel.date || rel.date < since || !RADAR_TYPES.has(String(rel.rtype || '').toLowerCase()))
                            continue;
                        if (rel.date.length >= 10 && rel.date > today)
                            continue; // announced, not out yet
                        // keep only the raw release: the per-render flags are re-applied fresh on every GET
                        const r = { ...rel, artistId: a.id, artistName: a.name };
                        delete r.inLibrary;
                        delete r.localName;
                        delete r.requestStatus;
                        out.push(r);
                    }
                }
                catch {
                    failed++; /* one artist failing must not sink the radar */
                }
                if (Date.now() - began <= RADAR_SLOW_MS)
                    slow = 0;
                else if (++slow >= RADAR_SLOW_LIMIT) {
                    busy = true;
                    queue.length = 0;
                }
            }
        }));
        if (busy) {
            log('radar: Lidarr is busy, the list stays as it is for now');
            return radarSaved()?.releases || [];
        }
        // Lidarr down: every artist failed, which is no news. The list stays.
        if (failed && failed === top.length)
            return radarSaved()?.releases || [];
        out.sort((x, y) => (y.date || '').localeCompare(x.date || ''));
        db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('radar', ?)").run(JSON.stringify({ at: Date.now(), releases: out }));
        await grabRadar(out).catch((e) => log(`radar: queueing new releases: ${e?.message || e}`));
        return out;
    })().finally(() => { radarBuild = null; });
    // The radar shows only what can be played, so what it finds is fetched:
    // every new release not in the library, not already on its way and not
    // one the download watcher gave up on is asked of Lidarr.
    const grabRadar = async (rels) => {
        if (!lidarr)
            return;
        const pending = await lidarr.statuses();
        const quit = givenUp(db);
        const have = new Map();
        let n = 0;
        for (const r of rels) {
            if (pending.has(r.album_id) || quit.has(r.album_id))
                continue;
            let h = have.get(r.artistId);
            if (!h) {
                h = matcher(creditedAlbums(db, r.artistId));
                have.set(r.artistId, h);
            }
            if (h(r.title))
                continue;
            try {
                if ((await lidarr.request(r.album_id)).status === 'queued')
                    n++;
            }
            catch (e) {
                log(`radar: ${r.artistName} - ${r.title}: ${e?.message || e}`);
            }
        }
        if (n)
            log(`radar: ${n} new releases queued`);
    };
    const radarStale = (saved) => !saved || Date.now() - saved.at >= RADAR_TTL;
    const radarMayTry = () => Date.now() - radarTriedAt >= RADAR_RETRY_MS;
    const refreshRadar = () => { if (radarStale(radarSaved()) && radarMayTry())
        buildRadar().catch((e) => log(`radar: ${e?.message || e}`)); };
    const radarRaw = async () => {
        const saved = radarSaved();
        if (!saved)
            return radarBuild || (radarMayTry() ? buildRadar() : []);
        refreshRadar();
        return saved.releases;
    };
    if (lidarr && process.env.NODE_ENV !== 'test') {
        setTimeout(refreshRadar, 5000).unref();
        setInterval(refreshRadar, 60 * 60 * 1000).unref();
    }
    app.get('/api/radar', auth, async (req) => {
        if (!lidarr)
            return { releases: [] };
        const [raw, status] = await Promise.all([radarRaw(), requestStatuses()]);
        // Only the asker's artists; a release two of them share shows once.
        const uid = req.user?.id;
        const mine = uid ? new Set(radarArtists(db, uid).map((a) => a.id)) : null;
        const seen = new Set();
        const picked = raw.filter((r) => (!mine || mine.has(r.artistId)) && !seen.has(r.album_id) && (seen.add(r.album_id), true));
        const have = new Map();
        const releases = picked.map((r) => {
            let h = have.get(r.artistId);
            if (!h) {
                h = matcher(creditedAlbums(db, r.artistId));
                have.set(r.artistId, h);
            }
            const local = h(r.title);
            return { ...r, inLibrary: local?.id ?? null, localName: local?.name ?? null, requestStatus: stateOf(status.get(r.album_id)) };
        }).filter((r) => r.inLibrary); // only what plays; the rest is being fetched (grabRadar)
        return { releases };
    });
}
//# sourceMappingURL=discover.js.map