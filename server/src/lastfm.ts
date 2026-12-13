import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DB } from './db.js';

const API = 'https://ws.audioscrobbler.com/2.0/';
const TOKEN_AGE = 60 * 60 * 1000;
const credentials = () => ({ key: process.env.LASTFM_API_KEY?.trim() || '', secret: process.env.LASTFM_API_SECRET?.trim() || '' });

class LastFmError extends Error {
  constructor(public code?: number) { super('Last.fm request failed'); }
}

type Pending = { expires: number; finishing: boolean; token?: string };
type Track = { durationMs: number; artist: string; title: string; album?: string };

export function registerLastFm(app: FastifyInstance, db: DB, fetcher: typeof fetch = fetch, keys = credentials()) {
  const enabled = !!(keys.key && keys.secret);
  const pending = new Map<string, Pending>();
  const auth = { preHandler: (app as any).requireUser };
  const uid = (req: any) => req.user.id as string;
  const find = db.prepare('SELECT username, session_key FROM lastfm_sessions WHERE user_id = ? AND api_key = ?');
  const remove = db.prepare('DELETE FROM lastfm_sessions WHERE user_id = ?');
  const account = (userId: string) => enabled ? find.get(userId, keys.key) as { username: string; session_key: string } | undefined : undefined;
  const status = (userId: string) => ({ enabled, username: account(userId)?.username ?? null });

  async function call(method: string, args: Record<string, string> = {}, post = false): Promise<any> {
    const params: Record<string, string> = { ...args, method, api_key: keys.key };
    const input = Object.keys(params).sort().map((name) => name + params[name]).join('');
    const api_sig = createHash('md5').update(input + keys.secret, 'utf8').digest('hex');
    const fields = new URLSearchParams({ ...params, api_sig, format: 'json' });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetcher(post ? API : `${API}?${fields}`, {
          method: post ? 'POST' : 'GET', body: post ? fields : undefined,
          signal: AbortSignal.timeout(10000), redirect: 'error',
        });
        const data = await res.json() as any;
        if (!res.ok || data?.error) throw new LastFmError(data?.error ?? res.status);
        return data;
      } catch (err) {
        const code = err instanceof LastFmError ? err.code : undefined;
        const retryable = code === undefined || code === 11 || code === 16 || code === 29 || code === 429 || (code !== undefined && code >= 500);
        if (!retryable || attempt === 2) throw err;
        await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
      }
    }
    throw new LastFmError();
  }

  app.get('/api/lastfm', auth, async (req: any) => status(uid(req)));
  app.post('/api/lastfm/start', auth, async (req: any, reply) => {
    if (!enabled) return reply.code(503).send({ error: 'Last.fm is disabled on this server.' });
    const userId = uid(req);
    for (const [id, entry] of pending) if (entry.expires <= Date.now()) pending.delete(id);
    const entry: Pending = { expires: Date.now() + TOKEN_AGE, finishing: false };
    pending.set(userId, entry);
    try {
      const { token } = await call('auth.getToken');
      if (!token || pending.get(userId) !== entry) throw new LastFmError();
      entry.token = token;
      return { url: `https://www.last.fm/api/auth/?${new URLSearchParams({ api_key: keys.key, token })}` };
    } catch {
      if (pending.get(userId) === entry) pending.delete(userId);
      return reply.code(502).send({ error: 'Could not start Last.fm authorization. Check the server API credentials.' });
    }
  });
  app.post('/api/lastfm/finish', auth, async (req: any, reply) => {
    const userId = uid(req), entry = pending.get(userId);
    if (!entry?.token || entry.expires <= Date.now()) return reply.code(409).send({ error: 'Start a new Last.fm connection.' });
    if (entry.finishing) return reply.code(409).send({ error: 'Last.fm authorization is already being checked.' });
    entry.finishing = true;
    try {
      const { session } = await call('auth.getSession', { token: entry.token });
      if (pending.get(userId) !== entry) return reply.code(409).send({ error: 'The connection request changed.' });
      if (!session?.key || !session.name) throw new LastFmError();
      db.prepare(`INSERT INTO lastfm_sessions (user_id, username, session_key, api_key) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET username=excluded.username, session_key=excluded.session_key, api_key=excluded.api_key`)
        .run(userId, session.name, session.key, keys.key);
      pending.delete(userId);
      return status(userId);
    } catch (err) {
      if (err instanceof LastFmError && err.code === 14) return reply.code(409).send({ error: 'Approve access on Last.fm first, then try again.' });
      if (err instanceof LastFmError && err.code === 15 && pending.get(userId) === entry) pending.delete(userId);
      return reply.code(502).send({ error: 'Could not connect to Last.fm. Try starting a new connection.' });
    } finally { entry.finishing = false; }
  });
  app.delete('/api/lastfm', auth, async (req: any) => {
    const userId = uid(req); pending.delete(userId); remove.run(userId); return status(userId);
  });

  async function scrobble(userId: string, original: { session_key: string }, track: Track, startedAt: number) {
    if (track.durationMs <= 30000 || !track.artist || !track.title || account(userId)?.session_key !== original.session_key) return;
    const fields = {
      sk: original.session_key, artist: track.artist, track: track.title,
      timestamp: String(Math.floor(startedAt / 1000)), duration: String(Math.round(track.durationMs / 1000)),
      ...(track.album ? { album: track.album } : {}),
    };
    try {
      const result = await call('track.scrobble', fields, true);
      if (Number(result.scrobbles?.['@attr']?.accepted) !== 1) app.log.warn('Last.fm did not accept a scrobble');
    } catch (err) {
      if (err instanceof LastFmError && err.code === 9) db.prepare('DELETE FROM lastfm_sessions WHERE user_id = ? AND session_key = ?').run(userId, original.session_key);
      app.log.warn({ code: err instanceof LastFmError ? err.code : undefined }, 'Last.fm scrobble failed');
    }
  }
  return { account, scrobble };
}
