// Home's Daily Mixes, truly daily: one per listener and artist, made on the
// first ask of the listener's local day and kept (daily_mixes) until the next
// one, through restarts. The day is the listener's own: the browser's
// offset (?tzo=, minutes as getTimezoneOffset reports them), else the last
// one it sent, else this server's.
//
// With BRAIN_DAILY_MIXES=1 and the brain on, the songs around the artist are
// the ones that sound like the artist's songs this listener plays most (CLAP,
// brain /similar), kept to the artist's scene (nearOf); a brain that is off, slow or old means the usual mix for
// that one. A mix is made once a day, so it waits longer than a queue's
// next song does (DAILY_BRAIN_MS): the brain answers in well under a second,
// but Home asks for every mix at once.
import crypto from 'node:crypto';
import { config } from './config.js';
import { brainSimilar, dislikedOf } from './brain.js';
import { cachedRel, deezerRelated } from './playlistreco.js';
// Songs kept per mix; a request for fewer gets the start of it, so the mix's
// page (50) and Play on Home (100) agree.
export const DAILY_SIZE = 100;
const KEEP_MS = 30 * 86400_000; // mixes of artists not asked for in a month go
const DAILY_BRAIN_MS = 10_000;
// The listener's calendar day at `now`, YYYY-MM-DD.
export const dayOf = (now, tzo) => new Date(now - tzo * 60000).toISOString().slice(0, 10);
const tzoOf = (x) => {
    if (x === undefined || x === null || x === '')
        return null;
    const n = Number(x);
    return Number.isFinite(n) && Math.abs(n) <= 14 * 60 ? Math.round(n) : null;
};
// The artist's songs this listener plays most (some of them, different ones
// most days), or any of theirs when they have not played them here.
function seedsOf(db, artistId, uid, day) {
    const like = `%"${artistId}"%`;
    const played = db.prepare('SELECT p.track_id id, COUNT(*) n FROM plays p JOIN tracks t ON t.id = p.track_id WHERE p.user_id = ? AND t.artist_ids LIKE ? GROUP BY p.track_id ORDER BY n DESC LIMIT 12').all(uid, like).map((r) => r.id);
    const pool = played.length ? played : db.prepare('SELECT id FROM tracks WHERE artist_ids LIKE ? LIMIT 200').all(like).map((r) => r.id);
    // the day picks which: stable within it, different across days
    const rank = (id) => crypto.createHash('sha1').update(`${day}|${id}`).digest().readUInt32BE(0);
    return [...pool].sort((a, b) => rank(a) - rank(b)).slice(0, 5);
}
// The artist's scene, for the brain to keep to: the artist, who they work
// with, Deezer's related artists (closest first) and, a little, theirs.
// Deezer answers are kept two weeks (ext_cache). Without a fetcher only
// what is kept counts; with one, Deezer gets budgetMs and no more.
export async function nearOf(db, artistId, o = {}) {
    const near = { [artistId]: 1 };
    const put = (id, w) => { if (id && (near[id] ?? 0) < w)
        near[id] = w; };
    // Who they work with: twice or more, or on a song of a few names (a charity
    // single of thirty does not make a scene).
    const together = new Map();
    for (const r of db.prepare('SELECT artist_ids FROM tracks WHERE artist_ids LIKE ? LIMIT 2000').all(`%"${artistId}"%`)) {
        const ids = JSON.parse(r.artist_ids);
        if (ids.length <= 4)
            for (const a of ids)
                together.set(a, (together.get(a) || 0) + 1);
    }
    for (const [a, k] of together)
        if (k >= 2 || together.size < 30)
            put(a, 0.6);
    near[artistId] = 1;
    const name = db.prepare('SELECT name FROM artists WHERE id = ?').get(artistId)?.name;
    const budget = o.budgetMs ?? 1500;
    const ask = () => Promise.race([deezerRelated(db, { id: artistId, name: name }, { fetcher: o.fetcher, deadline: Date.now() + budget }), new Promise((r) => setTimeout(() => r(null), budget))]);
    const first = cachedRel(db, artistId) ?? (name && o.fetcher ? await ask() : null);
    const rel = first?.related ?? [];
    rel.forEach((x, i) => put(x.id, 1 - 0.5 * i / Math.max(rel.length, 20)));
    for (const x of rel.slice(0, 10))
        if (x.id)
            for (const y of cachedRel(db, x.id)?.related ?? [])
                put(y.id, 0.35);
    return near;
}
const inflight = new Map();
export async function dailyMix(db, artistId, uid, make, o = {}) {
    const now = o.now ?? Date.now();
    const last = db.prepare('SELECT tzo FROM daily_mixes WHERE user_id = ? ORDER BY made DESC LIMIT 1').get(uid);
    const tzo = tzoOf(o.tzo) ?? last?.tzo ?? new Date(now).getTimezoneOffset();
    const day = dayOf(now, tzo);
    const kept = db.prepare('SELECT day, track_ids, source FROM daily_mixes WHERE user_id = ? AND artist_id = ?').get(uid, artistId);
    // a later day than today (the listener flew west) is still today's mix
    const fresh = (k) => k && k.day >= day;
    const out = (k) => {
        const dis = new Set(dislikedOf(db, uid));
        return { ids: JSON.parse(k.track_ids).filter((id) => !dis.has(id)), from: k.source === 'brain' ? 'brain' : 'own', day: k.day };
    };
    if (fresh(kept))
        return out(kept);
    const key = `${uid}|${artistId}|${day}`;
    let job = inflight.get(key);
    if (!job) {
        job = (async () => {
            let sounds = null;
            if (o.brain ?? config.brain.dailyMixes) {
                const seeds = seedsOf(db, artistId, uid, day);
                const seed = crypto.createHash('sha1').update(key).digest().readUInt32BE(0);
                const near = await (o.near ?? ((id) => nearOf(db, id)))(artistId).catch(() => ({}));
                sounds = await brainSimilar(db, { user: uid, seeds, n: DAILY_SIZE, exclude: seeds, seed, near }, { timeoutMs: DAILY_BRAIN_MS, ...o.brainOpts, log: o.log });
            }
            const ids = (await make(sounds ?? undefined, day)).map((t) => t.id).slice(0, DAILY_SIZE);
            const from = sounds ? 'brain' : 'own';
            db.prepare(`INSERT INTO daily_mixes (user_id, artist_id, day, tzo, track_ids, source, made) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, artist_id) DO UPDATE SET day = excluded.day, tzo = excluded.tzo, track_ids = excluded.track_ids, source = excluded.source, made = excluded.made`)
                .run(uid, artistId, day, tzo, JSON.stringify(ids), from, now);
            db.prepare('DELETE FROM daily_mixes WHERE made < ?').run(now - KEEP_MS);
            o.log?.(`daily mix ${artistId.slice(0, 6)} for ${uid.slice(0, 6)} on ${day}: ${ids.length} songs (${from})`);
            return { ids, from, day };
        })().finally(() => inflight.delete(key));
        inflight.set(key, job);
    }
    const made = await job, dis = new Set(dislikedOf(db, uid));
    return { ...made, ids: made.ids.filter((id) => !dis.has(id)) };
}
//# sourceMappingURL=dailymix.js.map