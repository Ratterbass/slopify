import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { parseFile } from 'music-metadata';
import path from 'node:path';
import { libraryVersion } from './db.js';
import { shuffleSize } from './libraryShuffle.js';
import { artPath, nearestBig, nearestSize, renderBig, SIZES } from './artwork.js';
import { ensureMosaic, playlistCover } from './mosaic.js';
import { popularOrder, relatedInLibrary, similarInLibrary } from './discover.js';
import { albumGenreMap } from './genres.js';
import { AUDIO_EXT, COVER_EXT, COVER_NAMES, splitArtists } from './scanner.js';
import { gainDb } from './loudness.js';
import { dailyMixArt, stations, topMixes, topMixTracks } from './homemixes.js';
import { brainNext, dislikedOf } from './brain.js';
import { dailyMix, nearOf, DAILY_SIZE } from './dailymix.js';
// The file's own format, named the way people know it: the parser says
// "MPEG 1 Layer 3" and "PCM"; a listener says MP3 and WAV.
export function formatOf(t) {
    const raw = String(t.codec || '');
    const ext = String(t.path || '').split('.').pop().toLowerCase();
    const codec = /layer 3/i.test(raw) ? 'MP3' : /^pcm/i.test(raw) ? (ext === 'aif' || ext === 'aiff' ? 'AIFF' : 'WAV')
        : /alac/i.test(raw) ? 'ALAC' : /aac/i.test(raw) ? 'AAC' : /opus/i.test(raw) ? 'Opus' : /vorbis/i.test(raw) ? 'Ogg Vorbis' : raw || (ext ? ext.toUpperCase() : null);
    if (!codec)
        return null;
    return { codec, lossless: ['FLAC', 'WAV', 'AIFF', 'ALAC', 'APE', 'WV'].includes(codec), bitrate: t.bitrate ?? null, sampleRate: t.sample_rate ?? null, bitDepth: t.bit_depth ?? null };
}
export const trackOut = (t) => ({
    id: t.id, title: t.title, artist: t.artist, artists: JSON.parse(t.artists), artistIds: JSON.parse(t.artist_ids),
    albumId: t.album_id, album: t.album, albumArtist: t.album_artist, trackNo: t.track_no, discNo: t.disc_no, year: t.year,
    genres: JSON.parse(t.genres), durationMs: t.duration_ms, codec: t.codec, bitrate: t.bitrate, cover: t.cover_hash ?? null,
    format: formatOf(t),
    // Volume normalization (loudness.ts): dB to play it at, as a track and
    // within its album; null until the song has been measured.
    gain: { track: gainDb({ loudness: t.loudness ?? null, peak: t.true_peak ?? null }), album: gainDb({ loudness: t.album_loudness ?? null, peak: t.album_peak ?? null }) },
    identity: { state: t.identity_state, score: t.identity_score }, addedAt: t.added_at,
});
const albumOut = (a) => ({ id: a.id, name: a.name, artist: a.artist, artistId: a.artist_id, year: a.year, trackCount: a.track_count, durationMs: a.duration_ms, cover: a.cover_hash, addedAt: a.added_at });
const artistOut = (a) => ({ id: a.id, name: a.name, trackCount: a.track_count, albumCount: a.album_count, image: a.image_hash, banner: a.banner_hash ?? null });
export const TRACK_SELECT = 'SELECT t.*, a.cover_hash, a.loudness AS album_loudness, a.true_peak AS album_peak FROM tracks t JOIN albums a ON a.id = t.album_id';
const page = (q) => ({ offset: Math.max(0, Number(q.offset) || 0), limit: Math.min(20000, Math.max(1, Number(q.limit) || 200)) });
export function tracksByIds(db, ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = db.prepare(`${TRACK_SELECT} WHERE t.id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
        const by = new Map(rows.map((r) => [r.id, trackOut(r)]));
        for (const id of chunk) {
            const t = by.get(id);
            if (t)
                out.push(t);
        }
    }
    return out;
}
// FTS5 prefix query from free text: each word becomes a prefix term; a
// hyphen/apostrophe stays inside a phrase.
export function ftsQuery(q) {
    const words = q.normalize('NFKC').replace(/[^\p{L}\p{N}\s']/gu, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 8);
    return words.map((w) => `"${w.replace(/"/g, '')}"*`).join(' ');
}
// Tracks that go with one: same artists first, then the same genres, shuffled.
// The track itself leads. Shared by the mix endpoint and the server player's
// end-of-queue continuation.
export function mixFor(db, id, limit) {
    const t = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id);
    return t ? mixFrom(db, [t], limit) : null;
}
// An album's or a playlist's radio: one of its songs leads, then songs that go
// with all of them (their artists and genres), the seeds themselves left out.
export function mixForSet(db, id, limit) {
    const album = db.prepare('SELECT 1 FROM albums WHERE id = ?').get(id);
    const seeds = (album
        ? db.prepare(`${TRACK_SELECT} WHERE t.album_id = ?`).all(id)
        : db.prepare(`${TRACK_SELECT} JOIN playlist_tracks p ON p.track_id = t.id WHERE p.playlist_id = ? ORDER BY p.pos`).all(id));
    if (!seeds.length)
        return null;
    const lead = seeds[Math.floor(Math.random() * seeds.length)];
    return mixFrom(db, [lead, ...seeds.filter((s) => s.id !== lead.id).sort(() => Math.random() - 0.5).slice(0, 9)], limit, new Set(seeds.map((s) => s.id)));
}
function mixFrom(db, seeds, limit, skip = new Set(seeds.map((s) => s.id))) {
    const artistIds = new Set(), genres = new Set();
    for (const s of seeds) {
        for (const a of JSON.parse(s.artist_ids))
            artistIds.add(a);
        for (const g of JSON.parse(s.genres))
            genres.add(g);
    }
    const pick = new Map();
    const add = (rows) => { for (const r of rows)
        if (!skip.has(r.id))
            pick.set(r.id, r); };
    const lead = seeds[0].id;
    for (const a of artistIds)
        add(db.prepare(`${TRACK_SELECT} WHERE t.artist_ids LIKE ? AND t.id != ? ORDER BY RANDOM() LIMIT 40`).all(`%"${a}"%`, lead));
    for (const g of genres)
        add(db.prepare(`${TRACK_SELECT} WHERE t.genres LIKE ? AND t.id != ? ORDER BY RANDOM() LIMIT 60`).all(`%${JSON.stringify(g)}%`, lead));
    if (pick.size < 20)
        add(db.prepare(`${TRACK_SELECT} WHERE t.id != ? ORDER BY RANDOM() LIMIT 60`).all(lead));
    const rows = [...pick.values()];
    for (let i = rows.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rows[i], rows[j]] = [rows[j], rows[i]];
    }
    return [seeds[0], ...rows.slice(0, limit - 1)];
}
// Seeded randomness: the same key gives the same draw (a Daily Mix's day),
// another key another one. No key: Math.random.
export function rngOf(key) {
    if (!key)
        return Math.random;
    let s = crypto.createHash('sha1').update(key).digest().readUInt32BE(0);
    return () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const shuffleWith = (xs, r) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
} return a; };
const playsOf = (db, uid) => new Map(uid ? db.prepare('SELECT track_id, COUNT(*) n FROM plays WHERE user_id = ? GROUP BY track_id').all(uid).map((r) => [r.track_id, r.n]) : []);
// Most played first; a tie by id, so the order holds from one day to the next.
const byPlays = (plays) => (a, b) => (plays.get(b.id) || 0) - (plays.get(a.id) || 0) || (a.id < b.id ? -1 : 1);
const ODD_TAKE = /\b(instrumental|karaoke|a ?cappella|acapella|sped[ -]?up|slowed|nightcore|skit|interlude|commentary)\b/i;
// Tags that say nothing about a scene on their own ("R&B" is K-pop ballads
// and Drake both).
const BROAD_TAG = /^(pop|r&b|rnb|hip[ -]?hop|rap|rock|electronic|dance|alternative|soul|other|unknown|music|world|soundtrack|soul, funk, r&b|hip-hop\/rap)$/i;
// Songs by other artists that share the artist's genres, for a short mix:
// the more of the artist's tags a song shares the better, and a song that
// shares only a broad one ("R&B", "Pop") is not one, unless broad tags are
// all the artist has.
export function genreFill(db, theirs, artistId, limit, rnd) {
    const tags = new Map();
    for (const t of theirs)
        for (const g of JSON.parse(t.genres))
            for (const p of String(g).split(/;/)) {
                const k = p.trim();
                if (k)
                    tags.set(k, (tags.get(k) || 0) + 1);
            }
    const top = [...tags].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([g]) => g);
    const specific = top.filter((g) => !BROAD_TAG.test(g));
    const need = specific.length ? specific : top;
    if (!need.length)
        return [];
    const seen = new Map();
    for (const g of top)
        for (const t of db.prepare(`${TRACK_SELECT} WHERE t.genres LIKE ? AND t.artist_ids NOT LIKE ? ORDER BY RANDOM() LIMIT 200`).all(`%${g}%`, `%"${artistId}"%`)) {
            if (seen.has(t.id))
                continue;
            const mine = new Set(JSON.parse(t.genres).flatMap((x) => String(x).split(/;/).map((p) => p.trim())));
            seen.set(t.id, { t, n: top.filter((x) => mine.has(x)).length, sp: need.filter((x) => mine.has(x)).length, r: rnd() });
        }
    const ok = [...seen.values()].filter((x) => x.sp >= 1);
    return ok.sort((a, b) => b.n - a.n || a.r - b.r).slice(0, limit).map((x) => x.t);
}
// Home's Daily Mix for an artist, Spotify-style: the artist (what this
// listener plays most first), artists like them that the library has (Deezer,
// cached), then the artist's genres; interleaved so the artist recurs without
// running back to back, one copy of each song. `sounds`: songs the brain
// heard as sounding like the artist (CLAP, dailymix.ts), closest first; they
// take the others' place, Deezer and genres only topping up a short list.
// `day` (a Daily Mix): the day picks the artist's songs and their order. It
// opens on one of their seven most played, a different one each day, and
// draws their other favourites from twice as many as it uses, so the same
// songs do not come back in the same places every morning.
export async function artistMix(db, artist, limit, uid, opts = {}) {
    const plays = playsOf(db, uid);
    const rnd = rngOf(opts.day ? `${opts.day}|${artist.id}|${uid || ''}` : undefined);
    const shuffle = (xs) => shuffleWith(xs, rnd);
    const byArtist = (aid) => db.prepare(`${TRACK_SELECT} WHERE t.artist_ids LIKE ?`).all(`%"${aid}"%`);
    // theirs: the ones they play most (a fifth of the mix), the rest at random
    const all = shuffle(byArtist(artist.id).sort((a, b) => (a.id < b.id ? -1 : 1)));
    const played = all.filter((t) => plays.has(t.id)).sort(byPlays(plays));
    const nFav = Math.ceil(limit * 0.2);
    let favs = played.slice(0, nFav);
    if (opts.day && played.length > 1) {
        const top = played.slice(0, 7);
        const n = Math.floor(Date.parse(`${opts.day}T00:00:00Z`) / 86400000);
        const lead = top[((n % top.length) + top.length) % top.length];
        favs = [lead, ...shuffle(played.slice(0, nFav * 2).filter((t) => t !== lead)).slice(0, nFav - 1)];
    }
    let own = [...favs, ...all.filter((t) => !favs.includes(t))].slice(0, Math.ceil(limit * 0.4));
    if (opts.day)
        own = [own[0], ...shuffle(own.slice(1))].filter(Boolean);
    const ids = opts.sounds || [];
    const found = ids.length ? new Map(db.prepare(`${TRACK_SELECT} WHERE t.id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => [r.id, r])) : new Map();
    let heard = ids.map((id) => found.get(id)).filter((t) => !!t && !JSON.parse(t.artist_ids).includes(artist.id));
    // The closest few open the mix; with a day, the rest in the day's order.
    if (opts.day)
        heard = [...heard.slice(0, 3), ...shuffle(heard.slice(3))];
    const others = [];
    if (heard.length < limit - own.length) {
        let similar = [];
        try {
            similar = await similarInLibrary(db, artist);
        }
        catch { /* offline: genres only */ }
        for (const s of similar.slice(0, 10))
            others.push(...shuffle(byArtist(s.id)).slice(0, 6));
    }
    if (heard.length + others.length < limit - own.length)
        others.push(...genreFill(db, all, artist.id, limit, rnd));
    // Skits, sped-up edits, a cappellas... only when that is all the artist has.
    const plain = (xs) => xs.filter((t) => !ODD_TAKE.test(t.title));
    if (plain(own).length)
        own = plain(own);
    return interleave(own, [...plain(heard), ...shuffle(plain(others))], limit);
}
const shuffled = (xs) => shuffleWith(xs, Math.random);
const byArtistId = (db, aid) => db.prepare(`${TRACK_SELECT} WHERE t.artist_ids LIKE ?`).all(`%"${aid}"%`);
const artistsOf = (t) => JSON.parse(t.artist_ids);
const artistRow = (db, aid) => db.prepare('SELECT id, name FROM artists WHERE id = ?').get(aid);
// Brain picks and related artists' songs, two to one.
function blend(brain, related) {
    const out = [];
    let i = 0, j = 0;
    while (i < brain.length || j < related.length) {
        if (i < brain.length)
            out.push(brain[i++]);
        if (i < brain.length)
            out.push(brain[i++]);
        if (j < related.length)
            out.push(related[j++]);
    }
    return out;
}
async function relatedSongs(db, artists, perArtist, skip, related, maxArtists = 12) {
    const lists = await Promise.all(artists.map((a) => related(a).catch(() => [])));
    const seen = new Set(artists.map((a) => a.id));
    const out = [];
    // Each seed artist's list in turn, so a set's artists all get theirs.
    for (let k = 0; out.length < maxArtists && lists.some((l) => l[k]); k++)
        for (const list of lists) {
            const r = list[k];
            if (!r || seen.has(r.id) || out.length >= maxArtists)
                continue;
            seen.add(r.id);
            out.push(shuffled(byArtistId(db, r.id).filter((t) => !skip.has(t.id))).slice(0, perArtist));
        }
    // Round-robin, so every related artist comes up early.
    const flat = [];
    for (let k = 0; k < perArtist; k++)
        for (const l of out)
            if (l[k])
                flat.push(l[k]);
    return flat;
}
// Songs of the seed's genres by other artists, for a list still short.
function genreSongs(db, from, notArtists, n) {
    const genres = new Map();
    for (const t of from)
        for (const g of JSON.parse(t.genres))
            genres.set(g, (genres.get(g) || 0) + 1);
    const out = [];
    for (const [g] of [...genres].sort((a, b) => b[1] - a[1]).slice(0, 3))
        out.push(...db.prepare(`${TRACK_SELECT} WHERE t.genres LIKE ? ORDER BY RANDOM() LIMIT ?`).all(`%${JSON.stringify(g)}%`, n));
    if (out.length < n)
        out.push(...db.prepare(`${TRACK_SELECT} ORDER BY RANDOM() LIMIT ?`).all(n));
    return shuffled(out.filter((t) => !artistsOf(t).some((a) => notArtists.has(a))));
}
// The radio's order: it opens on the seed song, the seed's artists come
// back every `every` songs (a quarter for an artist), no artist plays twice
// in a row, any other artist at most `perArtist` times, one copy of each
// song (a remaster or live take of the same title counts as one), nothing in
// `skip` (dislikes). It stops short rather than break those rules.
export function arrangeRadio(lead, seedSongs, others, limit, o = {}) {
    const every = Math.max(2, o.every ?? 4), perArtist = o.perArtist ?? 3, skip = o.skip ?? new Set();
    const seedArtists = o.seedArtists ?? new Set(lead ? artistsOf(lead) : []);
    const out = [];
    const ids = new Set(), keys = new Set();
    const count = new Map();
    const keyOf = (t) => `${t.artist.toLowerCase()}|${t.title.toLowerCase().replace(/\s*[([].*$/, '').replace(/\s+-\s+.*$/, '').trim()}`;
    const used = (t) => skip.has(t.id) || ids.has(t.id) || keys.has(keyOf(t));
    const capOk = (t) => artistsOf(t).every((a) => seedArtists.has(a) || (count.get(a) || 0) < perArtist);
    const place = (t) => { out.push(t); ids.add(t.id); keys.add(keyOf(t)); for (const a of artistsOf(t))
        count.set(a, (count.get(a) || 0) + 1); };
    const take = (q) => {
        const prev = new Set(out.length ? artistsOf(out[out.length - 1]) : []);
        for (let i = 0; i < q.length; i++) {
            const t = q[i];
            if (used(t)) {
                q.splice(i--, 1);
                continue;
            }
            if (artistsOf(t).some((a) => prev.has(a)) || !capOk(t))
                continue;
            q.splice(i, 1);
            return t;
        }
        return null;
    };
    const mine = [...seedSongs], rest = [...others];
    if (lead && !skip.has(lead.id))
        place(lead);
    while (out.length < limit) {
        const theirs = out.length % every === 0;
        const t = theirs ? take(mine) ?? take(rest) : take(rest) ?? null;
        // Out of others: the seed's own songs may fill in, still never two in a row.
        const u = t ?? (theirs ? null : take(mine));
        if (!u)
            break;
        place(u);
    }
    return out;
}
export async function buildRadio(db, seed, limit, ask, o = {}) {
    const related = o.related ?? ((a) => relatedInLibrary(db, a));
    const plays = playsOf(db, o.uid);
    const skip = new Set(o.uid ? dislikedOf(db, o.uid) : []);
    let lead, own, exclude, main, seeds, every, perRelated;
    if (seed.kind === 'artist') {
        const artist = artistRow(db, seed.id);
        if (!artist)
            return null;
        const all = shuffled(byArtistId(db, artist.id));
        if (!all.length)
            return null;
        const played = all.filter((t) => plays.has(t.id)).sort(byPlays(plays));
        // Nothing of theirs played here: the world's favourites (ListenBrainz) lead.
        const ranked = played.length ? played : await popularOrder(db, artist).then((ids) => { const by = new Map(all.map((t) => [t.id, t])); return ids.map((x) => by.get(x)).filter(Boolean); }).catch(() => all);
        const top = (ranked.length ? ranked : all).slice(0, 5);
        lead = top[Math.floor(Math.random() * top.length)];
        // Their favourites and the rest, half and half, after the lead.
        const favs = shuffled(ranked.slice(0, Math.ceil(limit * 0.3)).filter((t) => t !== lead));
        const rest = shuffled(all.filter((t) => t !== lead && !favs.includes(t)));
        own = [];
        for (let i = 0; own.length < all.length - 1 && (i < favs.length || i < rest.length); i++) {
            if (favs[i])
                own.push(favs[i]);
            if (rest[i])
                own.push(rest[i]);
        }
        exclude = new Set(all.map((t) => t.id));
        main = [artist];
        seeds = (rel) => [...(ranked.length ? ranked : all).slice(0, 6), ...rel.slice(0, 6)].map((t) => t.id);
        every = 4;
        perRelated = 3;
    }
    else if (seed.kind === 'track') {
        lead = db.prepare(`${TRACK_SELECT} WHERE t.id = ?`).get(seed.id) ?? null;
        if (!lead)
            return null;
        const first = artistRow(db, artistsOf(lead)[0] || '');
        const theirs = first ? byArtistId(db, first.id) : [];
        // Their eight most played (in a new order each time), then the rest.
        const mine = theirs.filter((t) => t.id !== lead.id), played = mine.filter((t) => plays.has(t.id)).sort(byPlays(plays));
        own = [...shuffled(played.slice(0, 8)), ...shuffled(mine.filter((t) => !played.slice(0, 8).includes(t)))];
        exclude = new Set([lead.id, ...theirs.map((t) => t.id)]);
        main = first ? [first] : [];
        seeds = () => [lead.id];
        every = 5;
        perRelated = 3;
    }
    else {
        const songs = (seed.kind === 'album'
            ? db.prepare(`${TRACK_SELECT} WHERE t.album_id = ?`).all(seed.id)
            : db.prepare(`${TRACK_SELECT} JOIN playlist_tracks p ON p.track_id = t.id WHERE p.playlist_id = ? ORDER BY p.pos`).all(seed.id));
        if (!songs.length)
            return null;
        const inSet = new Set(songs.map((t) => t.id));
        const pick = shuffled(songs.filter((t) => !skip.has(t.id)));
        lead = pick[0] ?? songs[0];
        // The set's main artists (most songs first): their songs outside it recur.
        const n = new Map();
        for (const t of songs)
            for (const a of artistsOf(t))
                n.set(a, (n.get(a) || 0) + 1);
        main = [...n].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([aid]) => artistRow(db, aid)).filter((a) => !!a);
        own = shuffled(main.flatMap((a) => byArtistId(db, a.id)).filter((t) => !inSet.has(t.id)));
        exclude = new Set([...inSet, ...own.map((t) => t.id)]);
        const l = lead;
        seeds = () => [l, ...pick.filter((t) => t !== l).slice(0, 14)].map((t) => t.id);
        every = 5;
        perRelated = 2;
    }
    const rel = await relatedSongs(db, main, perRelated, exclude, related);
    const asked = await ask(seeds(rel), Math.ceil(limit * 1.6), [...exclude]);
    const brain = asked ? tracksRows(db, asked).filter((t) => !exclude.has(t.id)) : [];
    let others = asked ? blend(brain, rel) : [...rel];
    // No brain, or a short answer: more of the related artists, then the genres.
    const mainIds = new Set([...main.map((a) => a.id), ...(lead ? artistsOf(lead) : [])]);
    const have = () => new Set(others.map((t) => t.id));
    if (others.length < limit) {
        const h = have();
        others = [...others, ...shuffled(await relatedSongs(db, main, 6, exclude, related)).filter((t) => !h.has(t.id))];
    }
    if (others.length < limit * 1.2) {
        const h = have();
        others = [...others, ...genreSongs(db, [lead, ...own.slice(0, 20)], mainIds, limit * 2).filter((t) => !exclude.has(t.id) && !h.has(t.id))];
    }
    const tracks = arrangeRadio(lead, own, others, limit, { every, skip, seedArtists: seed.kind === 'artist' || seed.kind === 'track' ? new Set([...mainIds]) : new Set(main.map((a) => a.id)) });
    return { tracks, from: asked ? 'brain' : 'own' };
}
// The older entry points (the ?mode=radio mix, "Play" on an artist card).
export async function artistRadio(db, artist, limit, uid, ask, o = {}) {
    return (await buildRadio(db, { kind: 'artist', id: artist.id }, limit, ask, { ...o, uid }))?.tracks ?? [];
}
export async function setRadio(db, id, limit, ask, o = {}) {
    const album = db.prepare('SELECT 1 FROM albums WHERE id = ?').get(id);
    return (await buildRadio(db, { kind: album ? 'album' : 'playlist', id }, limit, ask, o))?.tracks ?? null;
}
// The brain in radio mode for one listener, minus what their queue holds.
export const radioAskFor = (app, db, uid) => (seeds, n, exclude) => {
    const queue = (app.sessionOf?.(uid)?.queue || []);
    return brainNext(db, { user: uid, mode: 'radio', seeds, n, exclude: [...exclude, ...queue.slice(-500)].slice(-2000) }, { log: (m) => app.log.info(m) });
};
// Who a mix or a radio is: its seed artist first, then the artists with the
// most songs in its first `within` (what its page shows), up to `n`.
export function mixArtists(db, ids, seedArtist, n = 3, within = 50) {
    const rows = tracksRows(db, ids.slice(0, within));
    const count = new Map();
    rows.forEach((t, i) => { for (const a of artistsOf(t).slice(0, 1)) {
        const c = count.get(a);
        count.set(a, { n: (c?.n || 0) + 1, at: c?.at ?? i });
    } });
    const order = [...count].sort((x, y) => y[1].n - x[1].n || x[1].at - y[1].at).map(([a]) => a).filter((a) => a !== seedArtist);
    return [...(seedArtist ? [seedArtist] : []), ...order].slice(0, n).map((a) => artistRow(db, a)).filter((a) => !!a);
}
// A Daily Mix tile's photo for the day: the seed or one of the artists in
// that day's mix who has a picture, a different one each day (in turn by
// date), so the cover changes with the songs. Every device gets the same one.
// The day's pick is kept (kv mixcover:<user>:<seed>): the list of pictured
// artists changes length with the mix, and "in turn by date" alone could land
// on yesterday's photo again; the kept one is skipped the next day.
export function mixCover(db, ids, seedArtist, day, uid = '') {
    const pic = (id) => db.prepare('SELECT image_hash FROM artists WHERE id = ?').get(id)?.image_hash || null;
    const withPic = mixArtists(db, ids, seedArtist, 6).map((a) => ({ id: a.id, image: pic(a.id) })).filter((a) => a.image);
    if (!withPic.length)
        return { id: seedArtist, image: pic(seedArtist) };
    const key = `mixcover:${uid}:${seedArtist}`;
    let kept = null;
    try {
        kept = JSON.parse(db.prepare('SELECT v FROM kv WHERE k = ?').get(key)?.v || 'null');
    }
    catch { /* start over */ }
    if (kept?.day === day) {
        const same = withPic.find((a) => a.id === kept.id);
        if (same)
            return same;
    }
    const before = kept && kept.day !== day ? kept.id : kept?.prev;
    const n = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86400_000) || 0;
    let pick = withPic[n % withPic.length];
    if (pick.id === before && withPic.length > 1)
        pick = withPic[(n + 1) % withPic.length];
    db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(key, JSON.stringify({ day, id: pick.id, prev: before }));
    return pick;
}
function tracksRows(db, ids) {
    if (!ids.length)
        return [];
    const rows = new Map(db.prepare(`${TRACK_SELECT} WHERE t.id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => [r.id, r]));
    return ids.map((x) => rows.get(x)).filter((r) => !!r);
}
function interleave(own, others, limit) {
    const out = [];
    const seen = new Set();
    const key = (t) => `${t.artist.toLowerCase()}|${t.title.toLowerCase().replace(/\s*[([].*$/, '')}`;
    const push = (t) => { if (t && !seen.has(key(t))) {
        seen.add(key(t));
        out.push(t);
    } };
    let i = 0, j = 0;
    while (out.length < limit && (i < own.length || j < others.length)) {
        push(own[i++]); // the artist, then two others
        push(others[j++]);
        push(others[j++]);
    }
    return out.slice(0, limit);
}
export function registerLibrary(app, db, dataDir) {
    const auth = { preHandler: app.requireUser };
    app.get('/api/library', auth, async () => ({
        version: libraryVersion(db),
        tracks: db.prepare('SELECT COUNT(*) n FROM tracks').get().n,
        albums: db.prepare('SELECT COUNT(*) n FROM albums').get().n,
        artists: db.prepare('SELECT COUNT(*) n FROM artists').get().n,
        lastScan: db.prepare('SELECT started, finished, files, added, changed, removed FROM scans ORDER BY id DESC LIMIT 1').get() ?? null,
    }));
    app.get('/api/albums', auth, async (req) => {
        const { offset, limit } = page(req.query);
        const sort = req.query.sort === 'added' ? 'added_at DESC' : 'sort_name ASC';
        const rows = db.prepare(`SELECT * FROM albums ORDER BY ${sort} LIMIT ? OFFSET ?`).all(limit, offset);
        return { items: rows.map(albumOut), total: db.prepare('SELECT COUNT(*) n FROM albums').get().n, offset, limit };
    });
    app.get('/api/albums/:id', auth, async (req, reply) => {
        const a = db.prepare('SELECT * FROM albums WHERE id = ?').get(req.params.id);
        if (!a)
            return reply.code(404).send({ error: 'no such album' });
        const tracks = db.prepare(`${TRACK_SELECT} WHERE t.album_id = ? ORDER BY t.disc_no, t.track_no, t.title`).all(a.id).map(trackOut);
        return { ...albumOut(a), tracks };
    });
    app.get('/api/artists', auth, async (req) => {
        const { offset, limit } = page(req.query);
        const rows = db.prepare('SELECT * FROM artists ORDER BY sort_name LIMIT ? OFFSET ?').all(limit, offset);
        return { items: rows.map(artistOut), total: db.prepare('SELECT COUNT(*) n FROM artists').get().n, offset, limit };
    });
    app.get('/api/artists/:id', auth, async (req, reply) => {
        const id = req.params.id;
        const a = db.prepare('SELECT * FROM artists WHERE id = ?').get(id);
        if (!a)
            return reply.code(404).send({ error: 'no such artist' });
        const own = db.prepare('SELECT * FROM albums WHERE artist_id = ? ORDER BY year DESC, sort_name').all(id);
        const others = db.prepare(`SELECT DISTINCT a.* FROM albums a JOIN tracks t ON t.album_id = a.id WHERE t.artist_ids LIKE ? AND a.artist_id != ? ORDER BY a.year DESC`).all(`%"${id}"%`, id);
        // An album whose album-artist credit names this artist ("Drake, 21
        // Savage") is a collab and belongs to their discography; someone else's
        // album with one feature on it (Migos' Culture III) only appears on.
        const norm = (x) => x.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
        const isCollab = (al) => splitArtists(undefined, al.artist).some((n) => norm(n) === norm(a.name));
        const albums = [...own, ...others.filter(isCollab)].sort((x, y) => (y.year || 0) - (x.year || 0)).map(albumOut);
        const appearsOn = others.filter((al) => !isCollab(al)).map(albumOut);
        // Most played first (the page then reorders by real-world popularity, /popular).
        const tracks = db.prepare(`${TRACK_SELECT} LEFT JOIN (SELECT track_id, COUNT(*) n FROM plays GROUP BY track_id) pc ON pc.track_id = t.id WHERE t.artist_ids LIKE ? ORDER BY COALESCE(pc.n, 0) DESC, t.title LIMIT 200`).all(`%"${id}"%`).map(trackOut);
        const followed = !!db.prepare('SELECT 1 FROM artist_follows WHERE user_id = ? AND artist_id = ?').get(req.user?.id, id);
        return { ...artistOut(a), followed, albums, appearsOn, tracks };
    });
    // Any id -> what it is (album, artist or track), for a page opened by id.
    app.get('/api/items/:id', auth, async (req, reply) => {
        const id = req.params.id;
        const al = db.prepare('SELECT * FROM albums WHERE id = ?').get(id);
        if (al)
            return { kind: 'album', item: albumOut(al) };
        const ar = db.prepare('SELECT * FROM artists WHERE id = ?').get(id);
        if (ar)
            return { kind: 'artist', item: artistOut(ar) };
        const t = tracksByIds(db, [id])[0];
        if (t)
            return { kind: 'track', item: t };
        return reply.code(404).send({ error: 'no such item' });
    });
    const shuffleSample = db.prepare(`SELECT t.*, a.cover_hash
    FROM (SELECT id FROM tracks ORDER BY random() LIMIT ?) sample
    JOIN tracks t ON t.id = sample.id JOIN albums a ON a.id = t.album_id
    ORDER BY t.id`);
    const shufflePreference = db.prepare(`SELECT json_extract(json, '$.shuffleAllSize') AS size
    FROM prefs WHERE user_id = ? AND json_valid(json)`);
    app.get('/api/library/tracks', auth, async (req, reply) => {
        reply.header('Cache-Control', 'no-store');
        const preference = shufflePreference.get(req.user.id);
        const rows = shuffleSample.all(shuffleSize(preference?.size));
        // Older clients paginated this route. A null cursor also bounds their queue.
        return { items: rows.map(trackOut), next: null };
    });
    app.get('/api/tracks/:id', auth, async (req, reply) => {
        const t = tracksByIds(db, [req.params.id])[0];
        return t ?? reply.code(404).send({ error: 'no such track' });
    });
    app.get('/api/tracks', auth, async (req) => {
        const ids = String(req.query.ids || '').split(',').filter((x) => /^[0-9a-f]{32}$/.test(x)).slice(0, 2000);
        return { items: tracksByIds(db, ids) };
    });
    app.get('/api/search', auth, async (req) => {
        const q = String(req.query.q || '').trim().slice(0, 200);
        const limit = Math.min(50, Number(req.query.limit) || 20);
        if (!q)
            return { tracks: [], albums: [], artists: [] };
        const fq = ftsQuery(q);
        let tracks = [];
        if (fq) {
            try {
                tracks = db.prepare(`SELECT t.*, a.cover_hash, bm25(tracks_fts, 10, 5, 2) AS rank FROM tracks_fts f JOIN tracks t ON t.rowid = f.rowid JOIN albums a ON a.id = t.album_id WHERE tracks_fts MATCH ? ORDER BY rank LIMIT ?`).all(fq, limit).map(trackOut);
            }
            catch {
                tracks = [];
            }
        }
        // Albums and artists: every word of the query somewhere in name + artist
        // ("ok computer radiohead" finds the album), the exact name first.
        const words = q.normalize('NFKC').replace(/[%_]/g, '').split(/\s+/).filter(Boolean).slice(0, 8);
        if (!words.length)
            return { tracks, albums: [], artists: [] }; // only wildcards: no album/artist predicate to build
        const where = (expr) => words.map(() => `${expr} LIKE ? COLLATE NOCASE`).join(' AND ');
        const params = words.map((w) => `%${w}%`);
        const albums = db.prepare(`SELECT * FROM albums WHERE ${where("(name || ' ' || artist)")} ORDER BY (name = ? COLLATE NOCASE) DESC, track_count DESC LIMIT ?`).all(...params, q, limit).map(albumOut);
        const artists = db.prepare(`SELECT * FROM artists WHERE ${where('name')} ORDER BY (name = ? COLLATE NOCASE) DESC, track_count DESC LIMIT ?`).all(...params, q, limit).map(artistOut);
        // The listener's own themed playlists the words name ("rock", "christmas"; madeforyou.ts).
        const made = app.madeSearch?.(req.user.id, q) ?? [];
        return { tracks, albums, artists, made };
    });
    const radioAsk = (uid) => radioAskFor(app, db, uid);
    const todaysMix = (artist, me, tzo) => dailyMix(db, artist.id, me, (sounds, day) => artistMix(db, artist, DAILY_SIZE, me, { sounds, day }), { tzo, near: (id) => nearOf(db, id, { fetcher: fetch }), log: (m) => app.log.info(m) });
    app.get('/api/tracks/:id/mix', auth, async (req, reply) => {
        const id = req.params.id;
        const limit = Math.min(200, Number(req.query.limit) || 100);
        // An artist seeds Home's Daily Mixes.
        const artist = db.prepare('SELECT id, name FROM artists WHERE id = ?').get(id);
        if (artist) {
            const me = req.user?.id;
            // Radio and "more like this" (a ?mode) want fresh songs every time;
            // the Daily Mix (Home's tile, its page, a pinned artist) is the day's.
            if (me && req.query.mode === 'radio')
                return { items: (await artistRadio(db, artist, limit, me, radioAsk(me))).map(trackOut) };
            if (!me || req.query.mode)
                return { items: (await artistMix(db, artist, limit, me)).map(trackOut) };
            const m = await todaysMix(artist, me, req.query.tzo);
            return { items: tracksByIds(db, m.ids.slice(0, limit)), from: m.from, day: m.day, artists: mixArtists(db, m.ids, artist.id), cover: mixCover(db, m.ids, artist.id, m.day, me) };
        }
        // A song: the brain first (smart shuffle and autoplay land here when the
        // queue runs out; ?mode=radio for a song's radio), its own mix otherwise.
        const uid = req.user?.id;
        const seed = uid ? db.prepare(`${TRACK_SELECT} WHERE t.id = ?`).get(id) : undefined;
        if (seed && uid) {
            const mode = ['continue', 'smart', 'radio'].includes(req.query.mode) ? req.query.mode : 'continue';
            const queue = (app.sessionOf?.(uid)?.queue || []);
            const ids = await brainNext(db, { user: uid, mode, seeds: [id], n: limit - 1, exclude: [id, ...queue.slice(-500)], client: String(req.query.client || '') }, { log: (m) => app.log.info(m) });
            if (ids)
                return { items: [trackOut(seed), ...tracksByIds(db, ids)], from: 'brain' };
        }
        // An album's or a playlist's radio: related artists and the brain.
        if (uid && !seed && req.query.mode === 'radio') {
            const items = await setRadio(db, id, limit, radioAsk(uid));
            if (items)
                return { items: items.map(trackOut) };
        }
        // A track, or an album's / playlist's page ("Go to radio").
        const items = mixFor(db, id, limit) || mixForSet(db, id, limit);
        if (!items)
            return reply.code(404).send({ error: 'no such track' });
        return { items: items.map(trackOut) };
    });
    // Home's Made For You tiles: today's mix of each seed artist (made now if
    // it is a new day), and who is in it, so a tile reads as today's.
    app.get('/api/daily-mixes', auth, async (req) => {
        const me = req.user.id;
        const ids = [...new Set(String(req.query.ids || '').split(',').filter((x) => /^[0-9a-f]{32}$/.test(x)))].slice(0, 12);
        const items = await Promise.all(ids.map(async (id, i) => {
            const artist = db.prepare('SELECT id, name FROM artists WHERE id = ?').get(id);
            if (!artist)
                return null;
            const m = await todaysMix(artist, me, req.query.tzo);
            const cover = mixCover(db, m.ids, id, m.day, me);
            // The tile's picture, drawn: the cover photo, "Daily Mix" and its number (homemixes.ts).
            return { artistId: id, day: m.day, from: m.from, artists: mixArtists(db, m.ids, id), cover, art: await dailyMixArt(db, dataDir, i + 1, cover.image) };
        }));
        return { items: items.filter(Boolean) };
    });
    // Recommended Stations: radios of artists the listener plays, after the
    // ones seeding a Daily Mix (?skip=), with who each brings in.
    app.get('/api/home/stations', auth, async (req) => {
        const me = req.user.id;
        const skip = new Set(String(req.query.skip || '').split(',').filter((x) => /^[0-9a-f]{32}$/.test(x)));
        const tzo = req.query.tzo;
        return { items: await stations(db, dataDir, me, skip, async (a) => { const m = await todaysMix(a, me, tzo); return { artists: mixArtists(db, m.ids, a.id, 5) }; }) };
    });
    // Your top mixes: a mix of each genre the listener plays most.
    app.get('/api/home/mixes', auth, async (req) => ({ items: await topMixes(db, dataDir, req.user.id) }));
    app.get('/api/home/mixes/:genre', auth, async (req) => {
        const me = req.user.id;
        const genre = String(req.params.genre || '').slice(0, 40);
        return { items: tracksByIds(db, topMixTracks(db, me, genre)) };
    });
    // Search page tiles: one per canonical genre (genres.ts), covers from the
    // genre's most played albums, biggest shelves first.
    // Play counts aggregate the whole plays table, so they are cached for a
    // minute: popularity ordering can run a play behind.
    let playsCache = null;
    const albumPlays = () => {
        if (playsCache && Date.now() - playsCache.at < 60000)
            return playsCache.v;
        const v = new Map(db.prepare('SELECT t.album_id a, COUNT(*) n FROM plays p JOIN tracks t ON t.id = p.track_id GROUP BY t.album_id').all().map((r) => [r.a, r.n]));
        playsCache = { at: Date.now(), v };
        return v;
    };
    const genreAlbums = (name) => {
        const genreOf = albumGenreMap(db);
        return db.prepare('SELECT id, name, artist, artist_id, year, track_count, added_at, cover_hash FROM albums').all().filter((a) => genreOf.get(a.id) === name);
    };
    app.get('/api/browse', auth, async () => {
        const genreOf = albumGenreMap(db);
        const plays = albumPlays();
        const g = new Map();
        for (const a of db.prepare('SELECT id, track_count, cover_hash FROM albums').all()) {
            const name = genreOf.get(a.id) || 'Other';
            const e = g.get(name) || { n: 0, albums: [] };
            e.n += a.track_count;
            e.albums.push({ id: a.id, plays: plays.get(a.id) || 0, cover: a.cover_hash });
            g.set(name, e);
        }
        const tiles = [...g.entries()]
            .filter(([name, e]) => e.n >= 10 && name !== 'Other').concat(g.has('Other') ? [['Other', g.get('Other')]] : [])
            .sort((x, y) => (x[0] === 'Other' ? 1 : y[0] === 'Other' ? -1 : y[1].n - x[1].n))
            .slice(0, 24)
            .map(([name, e]) => {
            const top = e.albums.filter((a) => a.cover).sort((x, y) => y.plays - x.plays);
            return { id: `genre:${name}`, name, count: e.n, coverId: top[0]?.id ?? null, cover: top[0]?.cover ?? null, covers: top.slice(0, 4).map((a) => a.id), kind: 'genre' };
        });
        return { tiles };
    });
    // A genre's hub: how big it is, its most played artists and albums, what
    // just arrived. The page builds its sections from this one answer.
    app.get('/api/genres/:name', auth, async (req) => {
        const name = String(req.params.name || '').slice(0, 40);
        const albums = genreAlbums(name);
        const plays = albumPlays();
        const byPlays = [...albums].sort((x, y) => (plays.get(y.id) || 0) - (plays.get(x.id) || 0));
        const artists = new Map();
        for (const a of albums) {
            if (!a.artist_id || /^various/i.test(a.artist || ''))
                continue;
            const e = artists.get(a.artist_id) || { id: a.artist_id, name: a.artist, plays: 0, albums: 0 };
            e.plays += plays.get(a.id) || 0;
            e.albums++;
            artists.set(a.artist_id, e);
        }
        return {
            name,
            trackCount: albums.reduce((n, a) => n + a.track_count, 0),
            albumCount: albums.length,
            topArtists: [...artists.values()].sort((x, y) => y.plays - x.plays || y.albums - x.albums).slice(0, 12),
            albums: byPlays.slice(0, 60).map(albumOut),
            recent: [...albums].sort((x, y) => y.added_at - x.added_at).slice(0, 18).map(albumOut),
        };
    });
    // The genre's tracks, most played first (the hub's Popular list and the
    // search page's scoped search).
    const genreTracks = (name, limit) => {
        const ids = genreAlbums(name).map((a) => a.id);
        // One grouped pass over plays for the whole call, not a scan per chunk.
        const plays = new Map(db.prepare('SELECT track_id, COUNT(*) n FROM plays GROUP BY track_id').all().map((r) => [r.track_id, r.n]));
        const out = [];
        for (let i = 0; i < ids.length; i += 400) {
            const chunk = ids.slice(i, i + 400);
            for (const r of db.prepare(`${TRACK_SELECT} WHERE t.album_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) {
                r._n = plays.get(r.id) || 0;
                out.push(r);
            }
        }
        return out.sort((x, y) => y._n - x._n).slice(0, limit);
    };
    // The hub's Popular list walks every track of the genre; cached a minute
    // per genre (staleness is fine, the genre map itself is minutes stale too).
    const genreTracksCache = new Map();
    app.get('/api/genres/:name/tracks', auth, async (req) => {
        const name = String(req.params.name || '').slice(0, 40);
        const hit = genreTracksCache.get(name);
        if (hit && Date.now() - hit.at < 60000)
            return hit.v;
        const v = { items: genreTracks(name, 100).map(trackOut) };
        if (genreTracksCache.size > 64)
            genreTracksCache.clear(); // made-up names cannot grow it unbounded
        genreTracksCache.set(name, { at: Date.now(), v });
        return v;
    });
    // A shuffled sitting of the genre, leaning toward what gets played and liked.
    app.get('/api/genres/:name/mix', auth, async (req) => {
        const name = String(req.params.name || '').slice(0, 40);
        const liked = new Set(db.prepare('SELECT DISTINCT track_id FROM likes').all().map((r) => r.track_id));
        const pool = genreTracks(name, 4000).map((t) => ({ t, w: 1 + Math.min(t._n || 0, 20) + (liked.has(t.id) ? 5 : 0) }));
        const picked = [];
        while (picked.length < 50 && pool.length) {
            let r = Math.random() * pool.reduce((s, x) => s + x.w, 0);
            const i = pool.findIndex((x) => (r -= x.w) <= 0);
            picked.push(...pool.splice(i < 0 ? pool.length - 1 : i, 1).map((x) => x.t));
        }
        return { items: picked.map(trackOut) };
    });
    app.get('/api/lyrics/:id', auth, async (req, reply) => {
        const r = db.prepare('SELECT kind, lines, source FROM lyrics WHERE track_id = ?').get(req.params.id);
        if (!r)
            return reply.code(404).send({ error: 'no lyrics' });
        return { kind: r.kind, source: r.source, lines: JSON.parse(r.lines) };
    });
    // Artwork: public by hash (unguessable), immutable.
    app.get('/api/art/:hash/:file', async (req, reply) => {
        const { hash, file } = req.params;
        const m = /^(\d+)\.(webp|jpg)$/.exec(file);
        if (!/^[0-9a-f]{40}$/.test(hash) || !m)
            return reply.code(404).send();
        const size = nearestSize(Number(m[1]));
        const p = artPath(dataDir, hash, size, m[2]);
        if (!fs.existsSync(p))
            return reply.code(404).send();
        reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        reply.type(m[2] === 'webp' ? 'image/webp' : 'image/jpeg');
        return reply.send(fs.createReadStream(p));
    });
    app.get('/api/art/sizes', async () => ({ sizes: SIZES }));
    // The picture for any id: an album's cover, a track's album cover, an
    // artist's portrait (or its banner); a playlist's is playlistCover's
    // (mosaic.ts). Served straight from the rendered files; webp when accepted.
    const coverOf = (id, kind) => {
        // A cover Slopify drew (Home's mixes and stations, homemixes.ts).
        if (/^art_[0-9a-f]{40}$/.test(id))
            return kind === 'banner' ? null : id.slice(4);
        const al = db.prepare('SELECT cover_hash FROM albums WHERE id = ?').get(id);
        if (al)
            return al.cover_hash ?? null;
        const tr = db.prepare('SELECT a.cover_hash FROM tracks t JOIN albums a ON a.id = t.album_id WHERE t.id = ?').get(id);
        if (tr)
            return tr.cover_hash ?? null;
        // A track that left the library (replaced file = new id) still names its album:
        // rows a client kept from before the change keep their cover.
        const gt = db.prepare('SELECT a.cover_hash FROM gone_tracks g JOIN albums a ON a.id = g.album_id WHERE g.id = ?').get(id);
        if (gt?.cover_hash)
            return gt.cover_hash;
        // A library folder's uploaded picture.
        if (id.startsWith('fd_'))
            return db.prepare('SELECT cover_hash FROM library_folders WHERE id = ?').get(id)?.cover_hash ?? null;
        const ar = db.prepare('SELECT image_hash, banner_hash FROM artists WHERE id = ?').get(id);
        if (ar) {
            // A banner: the artist's wide photo when there is one (its size is
            // filled in by the route), else a wide cut of the portrait.
            if (kind === 'banner' && ar.banner_hash)
                return `${ar.banner_hash}/banner-{w}`;
            if (ar.image_hash)
                return kind === 'banner' ? `${ar.image_hash}/banner` : ar.image_hash;
            // No portrait yet: the cover of their biggest album (a broken image otherwise).
            if (kind === 'banner')
                return null;
            return db.prepare('SELECT cover_hash FROM albums WHERE artist_id = ? AND cover_hash IS NOT NULL ORDER BY track_count DESC LIMIT 1').get(id)?.cover_hash
                ?? db.prepare('SELECT a.cover_hash FROM tracks t JOIN albums a ON a.id = t.album_id WHERE t.artist_ids LIKE ? AND a.cover_hash IS NOT NULL LIMIT 1').get(`%"${id}"%`)?.cover_hash ?? null;
        }
        return null;
    };
    // The source bytes of a stored picture: from where the scan (or the
    // download) found them, a cover file, a track's embedded picture or a URL;
    // else, for a folder since renamed or moved in from the drop folder, the
    // covers and first tracks of the albums now showing it. Only bytes that
    // still hash to it count.
    const noOriginal = new Set();
    const originalOf = async (hash) => {
        const read = async (f) => {
            if (/^https?:\/\//.test(f)) {
                const r = await fetch(f, { signal: AbortSignal.timeout(15000) });
                return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
            }
            if (!AUDIO_EXT.has(path.extname(f).toLowerCase()))
                return await fsp.readFile(f);
            const pic = (await parseFile(f, { skipPostHeaders: true })).common.picture?.[0];
            return pic ? Buffer.from(pic.data) : null;
        };
        const src = db.prepare('SELECT src FROM artwork WHERE hash = ?').get(hash)?.src;
        const tracks = db.prepare('SELECT (SELECT t.path FROM tracks t WHERE t.album_id = a.id ORDER BY t.disc_no, t.track_no LIMIT 1) path FROM albums a WHERE a.cover_hash = ? LIMIT 3').all(hash).map((r) => r.path).filter(Boolean);
        const covers = tracks.flatMap((t) => COVER_NAMES.flatMap((n) => COVER_EXT.map((e) => path.join(path.dirname(t), n + e))));
        for (const f of [...(src ? [src] : []), ...covers, ...tracks]) {
            const b = await read(f).catch(() => null);
            if (b && crypto.createHash('sha1').update(b).digest('hex') === hash)
                return b;
        }
        return null;
    };
    // Own, larger bucket: one album grid is hundreds of covers, and every phone on
    // the LAN reaches the public hostname through the router's hairpin NAT, so the
    // whole house shares one client IP. The 600/min default 429'd covers.
    // Deliberately unauthenticated: the web client and the speaker bridge do carry
    // ?token= on these URLs, but follows.test.ts and speaker hardware fetching
    // artwork by bare URL pin the route public. The exposure is cover art behind
    // unguessable-ish hash ids, held in check by this route's own rate bucket;
    // flipping to requireUser is a one-liner here if that trade stops being worth it.
    app.get('/api/image/:id', { config: { rateLimit: { max: 6000, timeWindow: '1 minute' } } }, async (req, reply) => {
        const id = String(req.params.id || '');
        const q = req.query;
        const kind = q.kind === 'banner' ? 'banner' : 'primary';
        // A playlist's picture changes with its songs under the same URL: every
        // client asks again (a 304 while it is the same), none keeps an old grid.
        const playlist = id.startsWith('pl_');
        let hash;
        let mosaic = false;
        if (playlist) {
            const pc = playlistCover(db, id);
            hash = pc.hash;
            if (pc.parts) {
                mosaic = await ensureMosaic(dataDir, pc.hash, pc.parts);
                if (!mosaic)
                    hash = pc.parts[0];
            }
        }
        else
            hash = coverOf(id, kind);
        if (!hash)
            return reply.code(404).send();
        const webp = /image\/webp/.test(String(req.headers.accept || ''));
        const want = Number(q.size) || Number(q.maxHeight) || 320;
        const caching = (file) => {
            if (!playlist) {
                reply.header('Cache-Control', 'private, max-age=86400').header('Vary', 'Accept');
                return false;
            }
            const tag = `"${hash}-${path.basename(file)}"`;
            reply.header('Cache-Control', 'private, no-cache').header('Vary', 'Accept').header('ETag', tag);
            return req.headers['if-none-match'] === tag;
        };
        // Bigger than the largest stored copy: the big one, made now if need be;
        // the 640 copy when the original cannot be read (a grid has no original).
        if (kind === 'primary' && want > SIZES[SIZES.length - 1] && !hash.includes('/') && !mosaic) {
            const big = nearestBig(want);
            const p = path.join(dataDir, 'art', hash, `${big}.${webp ? 'webp' : 'jpg'}`);
            if (fs.existsSync(p) || (!noOriginal.has(hash) && await renderBig(dataDir, hash, big, () => originalOf(hash)))) {
                if (caching(p))
                    return reply.code(304).send();
                reply.type(webp ? 'image/webp' : 'image/jpeg');
                return reply.send(fs.createReadStream(p));
            }
            noOriginal.add(hash);
        }
        const size = kind === 'banner' ? 'banner' : String(nearestSize(want));
        // Banner width: 640 for a small screen or a slow / metered connection, 1280 otherwise.
        const [h, sub] = hash.replace('{w}', Number(q.w) > 0 && Number(q.w) <= 800 ? '640' : '1280').split('/');
        const p = path.join(dataDir, 'art', h, sub ? `${sub}.${webp ? 'webp' : 'jpg'}` : `${size}.${webp ? 'webp' : 'jpg'}`);
        if (!fs.existsSync(p))
            return reply.code(404).send();
        if (caching(p))
            return reply.code(304).send();
        reply.type(webp ? 'image/webp' : 'image/jpeg');
        return reply.send(fs.createReadStream(p));
    });
}
//# sourceMappingURL=library.js.map