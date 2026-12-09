export function playSrc(db, uid, trackId, ctx, picked = false) {
    const has = typeof ctx === 'string' && ctx.length > 0 && ctx.length <= 80;
    if (!has && !picked)
        return null; // nothing was picked: nothing to look up
    const t = db.prepare('SELECT album_id, artist_ids FROM tracks WHERE id = ?').get(trackId);
    if (!t)
        return null;
    if (has) {
        const ctx_ = ctx;
        if (ctx_ === t.album_id)
            return `album:${ctx_}`;
        if (ctx_.startsWith('artist:')) {
            const id = ctx_.slice(7);
            let ids = [];
            try {
                ids = JSON.parse(t.artist_ids);
            }
            catch { /* not a list */ }
            const albumArtist = db.prepare('SELECT artist_id FROM albums WHERE id = ?').get(t.album_id)?.artist_id;
            return id && ((Array.isArray(ids) && ids.includes(id)) || albumArtist === id) ? `artist:${id}` : null;
        }
        const inPl = db.prepare('SELECT 1 FROM playlists p JOIN playlist_tracks pt ON pt.playlist_id = p.id WHERE p.id = ? AND p.user_id = ? AND pt.track_id = ? LIMIT 1').get(ctx_, uid, trackId);
        return inPl ? `playlist:${ctx_}` : null;
    }
    return picked && !ctx ? `album:${t.album_id}` : null;
}
// The latest of each thing picked, newest first: [{ kind, id, at }].
export function recentSrcs(db, uid, limit = 24) {
    const rows = db.prepare('SELECT src, MAX(at) AS last FROM plays WHERE user_id = ? AND src IS NOT NULL GROUP BY src ORDER BY last DESC LIMIT ?').all(uid, limit);
    return rows.map((r) => { const i = r.src.indexOf(':'); return { kind: r.src.slice(0, i), id: r.src.slice(i + 1), at: r.last }; });
}
//# sourceMappingURL=playsrc.js.map