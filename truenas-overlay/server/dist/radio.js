import { dislikedOf } from './brain.js';
import { buildRadio, mixArtists, radioAskFor, tracksByIds } from './library.js';
export const RADIO_SIZE = 50;
export const RADIO_FRESH_MS = 24 * 3600_000;
const KEEP_MS = 30 * 86400_000; // radios not asked for in a month go
export function radioSeed(db, id, uid) {
    if (id.startsWith('pl_')) {
        const p = db.prepare('SELECT id, name FROM playlists WHERE id = ? AND user_id = ?').get(id, uid);
        return p ? { kind: 'playlist', id: p.id, name: p.name, artistId: null, albumId: null } : null;
    }
    if (!/^[0-9a-f]{32}$/.test(id))
        return null;
    const ar = db.prepare('SELECT id, name FROM artists WHERE id = ?').get(id);
    if (ar)
        return { kind: 'artist', id, name: ar.name, artistId: id, albumId: null };
    const al = db.prepare('SELECT id, name, artist_id FROM albums WHERE id = ?').get(id);
    if (al)
        return { kind: 'album', id, name: al.name, artistId: al.artist_id ?? null, albumId: id };
    const t = db.prepare('SELECT id, title, artist_ids, album_id FROM tracks WHERE id = ?').get(id);
    if (t)
        return { kind: 'track', id, name: t.title, artistId: JSON.parse(t.artist_ids)[0] ?? null, albumId: t.album_id };
    return null;
}
const inflight = new Map();
// The listener's radio for this seed: the kept one while fresh, else a new one.
export async function radioFor(db, seed, uid, ask, o = {}) {
    const now = o.now ?? Date.now();
    const kept = db.prepare('SELECT track_ids, source, made FROM radios WHERE user_id = ? AND seed_id = ?').get(uid, seed.id);
    const dis = new Set(dislikedOf(db, uid));
    const out = (r) => ({ ...r, ids: r.ids.filter((id) => !dis.has(id)) });
    if (kept && !o.refresh && now - kept.made < RADIO_FRESH_MS)
        return out({ ids: JSON.parse(kept.track_ids), from: kept.source === 'brain' ? 'brain' : 'own', made: kept.made });
    const key = `${uid}|${seed.id}`;
    let job = inflight.get(key);
    if (!job) {
        job = (async () => {
            const built = await buildRadio(db, seed, RADIO_SIZE, ask, { uid, related: o.related });
            if (!built?.tracks.length)
                return null;
            const ids = built.tracks.map((t) => t.id);
            db.prepare(`INSERT INTO radios (user_id, seed_id, kind, track_ids, source, made) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, seed_id) DO UPDATE SET kind = excluded.kind, track_ids = excluded.track_ids, source = excluded.source, made = excluded.made`)
                .run(uid, seed.id, seed.kind, JSON.stringify(ids), built.from, now);
            db.prepare('DELETE FROM radios WHERE made < ?').run(now - KEEP_MS);
            return { ids, from: built.from, made: now };
        })().finally(() => inflight.delete(key));
        inflight.set(key, job);
    }
    const made = await job;
    return made ? out(made) : null;
}
export function registerRadio(app, db) {
    const auth = { preHandler: app.requireUser };
    // Go to radio: make (or reuse) the listener's radio of :id and answer it
    // whole, songs included. ?refresh=1 makes it again now.
    app.post('/api/radio/:id', auth, async (req, reply) => {
        const uid = req.user.id;
        const seed = radioSeed(db, String(req.params.id || ''), uid);
        if (!seed)
            return reply.code(404).send({ error: 'no such item' });
        const q = req.query;
        const r = await radioFor(db, seed, uid, radioAskFor(app, db, uid), { refresh: q.refresh === '1' || q.refresh === 'true' });
        if (!r)
            return reply.code(404).send({ error: 'nothing to play' });
        app.log.info(`radio ${seed.kind} ${seed.id.slice(0, 6)} for ${uid.slice(0, 6)}: ${r.ids.length} songs (${r.from})`);
        return {
            id: `radio:${seed.id}`, seed, made: r.made, from: r.from,
            artists: mixArtists(db, r.ids, seed.kind === 'playlist' ? null : seed.artistId),
            items: tracksByIds(db, r.ids),
        };
    });
}
//# sourceMappingURL=radio.js.map