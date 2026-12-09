import { libraryVersion } from './db.js';
import { TRACK_SELECT, trackOut } from './library.js';
const TTL = 14 * 24 * 60 * 60 * 1000;
const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const baseTitle = (t) => norm(String(t || '').replace(/\s*[([].*$/, '').replace(/\s+-\s+.*$/, ''));
// Alternate takes are not recommendations: the playlist wants the song.
const ALT_TAKE = /\b(live|sped ?up|slowed|instrumental|inst|remix|acapella|a cappella|karaoke|version|reverb)\b|\bver\./i;
// Tags too broad to say anything about a scene.
const BROAD = new Set(['other', 'pop', 'hiphop', 'rap', 'rb', 'electronic', 'electronica', 'dance', 'rock', 'alternative', 'unknown', 'misc', 'music', 'soundtrack', 'filmsgames', 'world']);
// Deezer calls go through one slow lane (their limit is 50 per 5 s per IP).
// A page waiting on an answer goes ahead of the background warm.
const queues = { hi: [], lo: [] };
let pumping = false;
const pump = () => {
    if (pumping)
        return;
    const next = queues.hi.shift() || queues.lo.shift();
    if (!next)
        return;
    pumping = true;
    next();
    setTimeout(() => { pumping = false; pump(); }, 130);
};
const throttled = (fn, background = false) => new Promise((resolve, reject) => {
    (background ? queues.lo : queues.hi).push(() => { fn().then(resolve, reject); });
    pump();
});
// Which tracks credit which artist, built once per library version: the
// scoring asks about ~150 artists and a LIKE scan of the tracks is 35 ms each.
let index = null;
function artistIndex(db) {
    const v = libraryVersion(db);
    if (index?.v === v)
        return index.byArtist;
    const byArtist = new Map();
    for (const r of db.prepare('SELECT id, genres, artist_ids FROM tracks').iterate()) {
        for (const a of JSON.parse(r.artist_ids)) {
            let l = byArtist.get(a);
            if (!l)
                byArtist.set(a, l = []);
            l.push(r);
        }
    }
    index = { v, byArtist };
    return byArtist;
}
export function cachedRel(db, artistId) {
    const row = db.prepare('SELECT json, at FROM ext_cache WHERE k = ?').get(`dzrel:${artistId}`);
    return row && Date.now() - row.at < TTL ? JSON.parse(row.json) : null;
}
// Deezer's related list for a library artist, every entry in Deezer's order
// (rank matters), mapped to library ids where the library has them, plus the
// artist's Deezer fan count. A failure is not cached.
export async function deezerRelated(db, a, o = {}) {
    const hit = cachedRel(db, a.id);
    if (hit)
        return hit;
    const f = o.fetcher || fetch;
    const json = (url) => throttled(async () => {
        // Its turn came too late for the page that asked: skip, uncached.
        if (o.deadline && Date.now() > o.deadline)
            throw new Error('out of time');
        const r = await f(url, { signal: AbortSignal.timeout(8000) });
        if (!r.ok)
            throw new Error(`${url.split('?')[0]} ${r.status}`);
        const j = await r.json();
        if (j?.error)
            throw new Error(`deezer ${j.error.message || j.error.type}`);
        return j;
    }, o.background);
    try {
        const s = await json(`https://api.deezer.com/search/artist?q=${encodeURIComponent(a.name)}&limit=5`);
        const dz = (s.data || []).find((x) => norm(x.name) === norm(a.name));
        const out = { fans: dz ? Number(dz.nb_fan) || 0 : null, related: [] };
        if (dz) {
            const rel = await json(`https://api.deezer.com/artist/${dz.id}/related?limit=40`);
            const byName = db.prepare('SELECT id FROM artists WHERE name = ? COLLATE NOCASE');
            for (const r of rel.data || []) {
                const h = byName.get(r.name);
                out.related.push({ name: r.name, id: h && h.id !== a.id ? h.id : null });
            }
        }
        db.prepare('INSERT INTO ext_cache (k, json, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET json = excluded.json, at = excluded.at').run(`dzrel:${a.id}`, JSON.stringify(out), Date.now());
        return out;
    }
    catch (e) {
        if (e.message !== 'out of time')
            o.log?.(`related ${a.name}: ${e.message}`);
        return null;
    }
}
const tagsOf = (genres) => {
    const out = new Set();
    for (const g of genres)
        for (const p of String(g).split(/[;,/|]+/)) {
            const t = norm(p.replace(/hip[\s-]?hop/i, 'hiphop').replace(/\brnb\b/i, 'r&b'));
            if (t && !BROAD.has(t))
                out.add(t);
        }
    return out;
};
const cosine = (a, b) => {
    if (!a.size || !b.size)
        return null;
    let dot = 0, na = 0, nb = 0;
    for (const [k, v] of a) {
        dot += v * (b.get(k) || 0);
        na += v * v;
    }
    for (const v of b.values())
        nb += v * v;
    return dot / Math.sqrt(na * nb);
};
// Small seeded PRNG: the same Refresh generation gives the same ten.
const prng = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const weighted = (rnd, xs, w) => {
    const ws = xs.map(w);
    let r = rnd() * ws.reduce((s, x) => s + x, 0);
    for (let i = 0; i < xs.length; i++) {
        r -= ws[i];
        if (r <= 0)
            return i;
    }
    return xs.length - 1;
};
const SHOWN_KEEP = 150;
export async function playlistRecommendations(db, playlistId, uid, o = {}) {
    const n = o.n ?? 10, seed = o.seed ?? 0;
    const memKey = `recoshown:${uid}:${playlistId}`;
    let mem = null;
    try {
        mem = JSON.parse(db.prepare('SELECT v FROM kv WHERE k = ?').get(memKey)?.v || 'null');
    }
    catch { /* start over */ }
    // The same generation again (a page reopened): what it was picked from then.
    let base = mem ? (mem.seed === seed ? mem.base : mem.shown) : [];
    let out = await pick(db, playlistId, uid, o, n, seed, new Set(base));
    if (out.length < n && base.length) {
        base = [];
        out = await pick(db, playlistId, uid, o, n, seed, new Set());
    } // the circle ran out: round again
    if (out.length)
        db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(memKey, JSON.stringify({ seed, base, shown: [...base, ...out.map((t) => t.id)].slice(-SHOWN_KEEP) }));
    return out;
}
async function pick(db, playlistId, uid, o, n, seed, shown) {
    const deadline = Date.now() + (o.budgetMs ?? 4000);
    const idx = artistIndex(db);
    const byArtist = (a) => idx.get(a) || [];
    const rows = db.prepare(`${TRACK_SELECT} JOIN playlist_tracks pt ON pt.track_id = t.id WHERE pt.playlist_id = ?`).all(playlistId);
    if (!rows.length)
        return [];
    const have = new Set(rows.map((r) => r.id));
    // A song is its lead artist + title: another album's copy of a playlist
    // song is not a recommendation, another artist's song of that name is.
    const songKey = (t) => `${JSON.parse(t.artist_ids)[0] || ''}|${baseTitle(t.title)}`;
    const titles = new Set(rows.map(songKey));
    const prefs = JSON.parse(db.prepare('SELECT json FROM prefs WHERE user_id = ?').get(uid)?.json ?? '{}');
    const disliked = new Set(Object.keys(prefs.dislikes || {}));
    const nameOf = db.prepare('SELECT name FROM artists WHERE id = ?');
    const artist = (id) => ({ id, name: nameOf.get(id)?.name });
    // Before the deadline: fetch what is missing. After it: cache only, the
    // background warm fills the rest for next time.
    const rel = async (id) => {
        const hit = cachedRel(db, id);
        if (hit || Date.now() > deadline)
            return hit;
        const a = artist(id);
        if (!a.name)
            return null;
        missed = true;
        // Past the budget the page goes without; the answer still lands in the cache.
        return Promise.race([deezerRelated(db, { id, name: a.name }, { ...o, deadline }), new Promise((r) => setTimeout(() => r(null), Math.max(0, deadline - Date.now())))]);
    };
    let missed = false;
    // The playlist's artists, weighted by share of its songs (a feature counts
    // as part of a song).
    const w = new Map();
    for (const r of rows) {
        const ids = JSON.parse(r.artist_ids);
        for (const a of ids)
            w.set(a, (w.get(a) || 0) + 1 / ids.length);
    }
    for (const [a, v] of w)
        w.set(a, v / rows.length);
    const top = [...w].sort((x, y) => y[1] - x[1]).slice(0, 30).map(([a]) => a);
    const ptags = new Map();
    for (const r of rows)
        for (const t of tagsOf(JSON.parse(r.genres)))
            ptags.set(t, (ptags.get(t) || 0) + 1);
    // Forward: who the playlist's artists point to, by rank.
    const score = new Map();
    const src = new Map(); // candidate -> playlist artist -> contribution
    const add = (c, p, v) => {
        score.set(c, (score.get(c) || 0) + v);
        const m = src.get(c) || new Map();
        m.set(p, (m.get(p) || 0) + v);
        src.set(c, m);
    };
    const seedRel = new Map();
    await Promise.all(top.map(async (p) => seedRel.set(p, await rel(p))));
    for (const p of top)
        (seedRel.get(p)?.related || []).forEach((r, i, all) => { if (r.id)
            add(r.id, p, w.get(p) * (1 - i / Math.max(all.length, 20))); });
    for (const [p, v] of w)
        add(p, p, v * 0.6);
    // Collaborators: having worked with a playlist artist at all, not how often
    // (a star with 300 features would otherwise drag in every guest).
    for (const p of top) {
        const co = new Set();
        for (const t of byArtist(p))
            for (const b of JSON.parse(t.artist_ids))
                co.add(b);
        co.delete(p);
        for (const b of co)
            add(b, p, w.get(p) * 0.25 / Math.sqrt(co.size));
    }
    const circle = new Set([...w.keys()]);
    for (const r of seedRel.values())
        for (const x of r?.related || [])
            if (x.id)
                circle.add(x.id);
    // Backward + popularity + tag fit, for the strongest 60.
    const cand = [...score].sort((x, y) => y[1] - x[1]).slice(0, 60).map(([a]) => a);
    const candRel = new Map();
    await Promise.all(cand.map(async (c) => candRel.set(c, seedRel.get(c) ?? await rel(c))));
    const lf = [];
    for (const [p, v] of w) {
        const f = (seedRel.get(p) ?? candRel.get(p))?.fans;
        if (f)
            for (let i = 0; i < Math.max(1, Math.round(v * 100)); i++)
                lf.push(Math.log10(1 + f));
    }
    lf.sort((a, b) => a - b);
    const med = lf.length ? lf[lf.length >> 1] : null;
    const artistTags = (a) => {
        const m = new Map();
        for (const t of byArtist(a).slice(0, 400))
            for (const g of tagsOf(JSON.parse(t.genres)))
                m.set(g, (m.get(g) || 0) + 1);
        return m;
    };
    const final = new Map();
    for (const c of cand) {
        const r = candRel.get(c);
        const back = r && r.related.length ? r.related.filter((x) => x.id && circle.has(x.id)).length / Math.max(r.related.length, 10) : 0.15;
        const tg = cosine(artistTags(c), ptags);
        const fit = tg === null ? 1 : 0.35 + 0.65 * Math.min(1, tg * 1.6);
        const pop = !r?.fans || med === null ? 1 : Math.exp(-Math.max(0, Math.log10(1 + r.fans) - med - 0.5) / 1.2);
        final.set(c, (score.get(c) + 0.15 * back) * (0.4 + back) * fit * pop);
    }
    // Each candidate's best few songs: theirs (not a guest spot) with credits
    // inside the circle, played/liked first. One song per artist, two for the
    // playlist's own artists.
    const known = new Set([...circle, ...final.keys()]);
    const plays = new Map(db.prepare('SELECT track_id, COUNT(*) n FROM plays WHERE user_id = ? GROUP BY track_id').all(uid).map((r) => [r.track_id, r.n]));
    const likes = new Set(db.prepare('SELECT track_id FROM likes WHERE user_id = ?').all(uid).map((r) => r.track_id));
    const rnd = prng(seed * 7919 + shown.size);
    const pool = [];
    for (const a of [...final].sort((x, y) => y[1] - x[1]).slice(0, 40).map(([a]) => a)) {
        const ids = byArtist(a).slice(0, 900).map((x) => x.id);
        const ts = (ids.length ? db.prepare(`${TRACK_SELECT} WHERE t.id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [])
            .filter((t) => !have.has(t.id) && !shown.has(t.id) && !disliked.has(t.id) && !titles.has(songKey(t)) && !ALT_TAKE.test(t.title))
            .map((t) => {
            const ids = JSON.parse(t.artist_ids);
            const cred = ids.filter((x) => known.has(x)).length / ids.length;
            return { t, q: (1 + 0.4 * Math.log1p(plays.get(t.id) || 0) + (likes.has(t.id) ? 0.6 : 0) + rnd() * 0.8) * (0.3 + 0.7 * cred) * (ids[0] === a ? 1 : 0.7) };
        })
            .sort((x, y) => y.q - x.q);
        ts.slice(0, 5).forEach((x, k) => pool.push({ s: final.get(a) * x.q * 0.85 ** k, a, t: x.t }));
    }
    const main = (c) => { const m = src.get(c); return m ? [...m].sort((x, y) => y[1] - x[1])[0][0] : c; };
    const out = [];
    const per = new Map();
    const seen = new Set();
    const fromSrc = new Map();
    while (pool.length && out.length < n) {
        const k = weighted(rnd, pool, (c) => c.s ** 1.5 * 0.35 ** (fromSrc.get(main(c.a)) || 0));
        const { a, t } = pool.splice(k, 1)[0];
        const key = songKey(t);
        if ((per.get(a) || 0) >= (w.has(a) ? 2 : 1) || seen.has(key))
            continue;
        per.set(a, (per.get(a) || 0) + 1);
        seen.add(key);
        fromSrc.set(main(a), (fromSrc.get(main(a)) || 0) + 1);
        out.push(t);
    }
    if (missed)
        o.onMiss?.();
    return out;
}
// Fill the Deezer cache for every playlist's artists and the artists they
// point to, so the first open of a playlist does not wait on Deezer.
export async function warmPlaylistReco(db, o = {}) {
    const seeds = db.prepare(`SELECT DISTINCT t.artist_ids FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id${o.playlistId ? ' WHERE pt.playlist_id = ?' : ''}`).all(...(o.playlistId ? [o.playlistId] : []))
        .flatMap((r) => JSON.parse(r.artist_ids));
    const nameOf = db.prepare('SELECT name FROM artists WHERE id = ?');
    const todo = [...new Set(seeds)];
    const done = new Set();
    let fetched = 0;
    const visit = async (id) => {
        if (done.has(id))
            return null;
        done.add(id);
        if (cachedRel(db, id))
            return cachedRel(db, id);
        const name = nameOf.get(id)?.name;
        if (!name)
            return null;
        fetched++;
        return deezerRelated(db, { id, name }, { ...o, background: o.background ?? true });
    };
    const next = [];
    for (const id of todo) {
        const r = await visit(id);
        for (const x of r?.related || [])
            if (x.id)
                next.push(x.id);
    }
    for (const id of next)
        await visit(id);
    return fetched;
}
export function registerPlaylistReco(app, db, o = {}) {
    const auth = { preHandler: app.requireUser };
    app.get('/api/playlists/:id/recommended', auth, async (req, reply) => {
        const uid = req.user.id;
        const p = db.prepare('SELECT id FROM playlists WHERE id = ? AND user_id = ?').get(req.params.id, uid);
        if (!p)
            return reply.code(404).send({ error: 'no such playlist' });
        const q = req.query;
        // A playlist Deezer has not been asked about yet: fetch its circle now, at
        // page priority, so a Refresh a few seconds later has all of it.
        const onMiss = () => { void warmPlaylistReco(db, { ...o, playlistId: p.id, background: false }).catch(() => { }); };
        const items = await playlistRecommendations(db, p.id, uid, { ...o, n: Math.min(Number(q.limit) || 10, 30), seed: Number(q.seed) || 0, onMiss });
        return { items: items.map(trackOut) };
    });
    if (!o.warm)
        return;
    let running = false;
    const warm = () => {
        if (running)
            return;
        running = true;
        warmPlaylistReco(db, o).then((n) => { if (n)
            o.log?.(`playlist recommendations: warmed ${n} artists`); }).catch(() => { }).finally(() => { running = false; });
    };
    const first = setTimeout(warm, 90 * 1000);
    const every = setInterval(warm, 6 * 60 * 60 * 1000);
    app.addHook('onClose', async () => { clearTimeout(first); clearInterval(every); });
}
//# sourceMappingURL=playlistreco.js.map