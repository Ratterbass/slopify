import { createHash } from 'node:crypto';
const API = 'https://ws.audioscrobbler.com/2.0/';
const TOKEN_AGE = 60 * 60 * 1000;
const credentials = () => ({
    key: process.env.LASTFM_API_KEY?.trim() || '',
    secret: process.env.LASTFM_API_SECRET?.trim() || '',
});
class LastFmError extends Error {
    code;
    constructor(code) {
        super('Last.fm request failed');
        this.code = code;
    }
}
export function registerLastFm(app, db, fetcher = fetch, keys = credentials()) {
    const enabled = !!(keys.key && keys.secret);
    const pending = new Map();
    const auth = { preHandler: app.requireUser };
    const uid = (req) => req.user.id;
    const find = db.prepare('SELECT username, session_key FROM lastfm_sessions WHERE user_id = ? AND api_key = ?');
    const remove = db.prepare('DELETE FROM lastfm_sessions WHERE user_id = ?');
    const account = (userId) => enabled ? find.get(userId, keys.key) : undefined;
    const status = (userId) => ({ enabled, username: account(userId)?.username ?? null });
    async function call(method, args = {}, post = false) {
        const params = { ...args, method, api_key: keys.key };
        const input = Object.keys(params).sort().map((name) => name + params[name]).join('');
        const api_sig = createHash('md5').update(input + keys.secret, 'utf8').digest('hex');
        const fields = new URLSearchParams({ ...params, api_sig, format: 'json' });
        const res = await fetcher(post ? API : `${API}?${fields}`, {
            method: post ? 'POST' : 'GET',
            body: post ? fields : undefined,
            signal: AbortSignal.timeout(10000),
            redirect: 'error',
        });
        const data = await res.json();
        if (!res.ok || data?.error)
            throw new LastFmError(data?.error);
        return data;
    }
    app.get('/api/lastfm', auth, async (req) => status(uid(req)));
    app.post('/api/lastfm/start', auth, async (req, reply) => {
        if (!enabled)
            return reply.code(503).send({ error: 'Last.fm is disabled on this server.' });
        const userId = uid(req);
        for (const [id, entry] of pending)
            if (entry.expires <= Date.now())
                pending.delete(id);
        const entry = { expires: Date.now() + TOKEN_AGE, finishing: false };
        pending.set(userId, entry);
        try {
            const { token } = await call('auth.getToken');
            if (!token || pending.get(userId) !== entry)
                throw new LastFmError();
            entry.token = token;
            return { url: `https://www.last.fm/api/auth/?${new URLSearchParams({ api_key: keys.key, token })}` };
        }
        catch {
            if (pending.get(userId) === entry)
                pending.delete(userId);
            return reply.code(502).send({ error: 'Could not start Last.fm authorization. Check the server API credentials.' });
        }
    });
    app.post('/api/lastfm/finish', auth, async (req, reply) => {
        const userId = uid(req);
        const entry = pending.get(userId);
        if (!entry?.token || entry.expires <= Date.now()) {
            return reply.code(409).send({ error: 'Start a new Last.fm connection.' });
        }
        if (entry.finishing)
            return reply.code(409).send({ error: 'Last.fm authorization is already being checked.' });
        entry.finishing = true;
        try {
            const { session } = await call('auth.getSession', { token: entry.token });
            if (pending.get(userId) !== entry)
                return reply.code(409).send({ error: 'The connection request changed.' });
            if (!session?.key || !session.name)
                throw new LastFmError();
            db.prepare(`INSERT INTO lastfm_sessions (user_id, username, session_key, api_key) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET username=excluded.username, session_key=excluded.session_key, api_key=excluded.api_key`)
                .run(userId, session.name, session.key, keys.key);
            pending.delete(userId);
            return status(userId);
        }
        catch (err) {
            if (err instanceof LastFmError && err.code === 14) {
                return reply.code(409).send({ error: 'Approve access on Last.fm first, then try again.' });
            }
            if (err instanceof LastFmError && err.code === 15 && pending.get(userId) === entry)
                pending.delete(userId);
            return reply.code(502).send({ error: 'Could not connect to Last.fm. Try starting a new connection.' });
        }
        finally {
            entry.finishing = false;
        }
    });
    app.delete('/api/lastfm', auth, async (req) => {
        const userId = uid(req);
        pending.delete(userId);
        remove.run(userId);
        return status(userId);
    });
    async function scrobble(userId, original, track, startedAt) {
        if (track.durationMs <= 30000 || !track.artist || !track.title)
            return;
        if (account(userId)?.session_key !== original.session_key)
            return;
        const fields = {
            sk: original.session_key, artist: track.artist, track: track.title,
            timestamp: String(Math.floor(startedAt / 1000)), duration: String(Math.round(track.durationMs / 1000)),
            ...(track.album ? { album: track.album } : {}),
        };
        try {
            const result = await call('track.scrobble', fields, true);
            if (Number(result.scrobbles?.['@attr']?.accepted) !== 1)
                app.log.warn('Last.fm did not accept a scrobble');
        }
        catch (err) {
            if (err instanceof LastFmError && err.code === 9) {
                db.prepare('DELETE FROM lastfm_sessions WHERE user_id = ? AND session_key = ?').run(userId, original.session_key);
            }
            app.log.warn({ code: err instanceof LastFmError ? err.code : undefined }, 'Last.fm scrobble failed');
        }
    }
    return { account, scrobble };
}
//# sourceMappingURL=lastfm.js.map