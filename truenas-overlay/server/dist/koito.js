const UA = 'slopify/0.1 (https://github.com/lukasbaxter/slopify)';
function configuredEndpoint() {
    const raw = process.env.KOITO_LISTENBRAINZ_URL?.trim();
    if (!raw)
        return '';
    try {
        const url = new URL(raw);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
            return '';
        return url.toString().replace(/\/+$/, '');
    }
    catch {
        return '';
    }
}
export function registerKoito(app, db, fetcher = fetch) {
    const endpoint = configuredEndpoint();
    const auth = { preHandler: app.requireUser };
    const uid = (req) => req.user.id;
    const find = db.prepare('SELECT token FROM koito_tokens WHERE user_id = ?');
    const save = db.prepare(`INSERT INTO koito_tokens (user_id, token) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET token = excluded.token`);
    const remove = db.prepare('DELETE FROM koito_tokens WHERE user_id = ?');
    const tokenFor = (userId) => find.get(userId)?.token ?? null;
    const status = (userId) => ({ enabled: !!endpoint, connected: !!tokenFor(userId) });
    app.get('/api/koito', auth, async (req) => status(uid(req)));
    app.put('/api/koito', auth, async (req, reply) => {
        if (!endpoint)
            return reply.code(503).send({ error: 'Koito is not configured on this server.' });
        const value = req.body?.token;
        const token = typeof value === 'string' ? value.trim() : '';
        if (!token || token.length > 4096 || /[\r\n]/.test(token)) {
            return reply.code(400).send({ error: 'Enter a valid Koito API key.' });
        }
        save.run(uid(req), token);
        return status(uid(req));
    });
    app.delete('/api/koito', auth, async (req) => {
        remove.run(uid(req));
        return status(uid(req));
    });
    async function submit(userId, track, listenedAt) {
        const token = tokenFor(userId);
        if (!endpoint || !token || !track.artist || !track.title || track.durationMs <= 30000)
            return;
        const body = {
            listen_type: 'single',
            payload: [{
                    listened_at: Math.floor(listenedAt / 1000),
                    track_metadata: {
                        artist_name: track.artist,
                        track_name: track.title,
                        ...(track.album ? { release_name: track.album } : {}),
                        additional_info: {
                            duration_ms: track.durationMs,
                            media_player: 'Slopify',
                            submission_client: 'Slopify',
                        },
                    },
                }],
        };
        try {
            const response = await fetcher(`${endpoint}/submit-listens`, {
                method: 'POST',
                headers: {
                    Authorization: `Token ${token}`,
                    'Content-Type': 'application/json',
                    'User-Agent': UA,
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(10000),
                redirect: 'error',
            });
            if (!response.ok)
                app.log.warn({ status: response.status }, 'Koito scrobble failed');
        }
        catch (err) {
            app.log.warn({ err }, 'Koito scrobble failed');
        }
    }
    return { tokenFor, submit };
}
//# sourceMappingURL=koito.js.map