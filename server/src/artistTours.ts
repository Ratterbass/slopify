import type { DB } from './db.js';
import type { FastifyInstance } from 'fastify';
import type { EventProviderEvent } from './eventProviders.js';
import { config } from './config.js';

export type ArtistTourSettings = {
  enabled: boolean;
  countryCode: string | null;
  city: string | null;
  worldwide: boolean;
  radiusKm: number;
  includeFollows: boolean;
  includeLikedTracks: boolean;
  includeLikedAlbums: boolean;
  includeFeatured: boolean;
};

export const DEFAULT_TOUR_SETTINGS: ArtistTourSettings = {
  enabled: true, countryCode: null, city: null, worldwide: false, radiusKm: 100,
  includeFollows: true, includeLikedTracks: true, includeLikedAlbums: true, includeFeatured: false,
};

const cleanText = (value: unknown, max: number) => typeof value === 'string'
  ? [...value].filter((c) => { const n = c.codePointAt(0)!; return n >= 32 && n !== 127; }).join('').trim().slice(0, max) || null
  : null;

export function normalizeTourSettings(input: unknown, base = DEFAULT_TOUR_SETTINGS): ArtistTourSettings {
  const x = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const rawCountry = typeof x.countryCode === 'string' ? x.countryCode.trim() : null;
  const country = rawCountry === null ? base.countryCode : rawCountry.toUpperCase();
  const city = x.city === undefined ? base.city : cleanText(x.city, 100);
  const radius = Number(x.radiusKm);
  return {
    enabled: typeof x.enabled === 'boolean' ? x.enabled : base.enabled,
    countryCode: country === null || /^[A-Z]{2}$/.test(country) ? country : base.countryCode,
    city,
    worldwide: typeof x.worldwide === 'boolean' ? x.worldwide : base.worldwide,
    radiusKm: Number.isFinite(radius) ? Math.min(1000, Math.max(5, Math.round(radius))) : base.radiusKm,
    includeFollows: typeof x.includeFollows === 'boolean' ? x.includeFollows : base.includeFollows,
    includeLikedTracks: typeof x.includeLikedTracks === 'boolean' ? x.includeLikedTracks : base.includeLikedTracks,
    includeLikedAlbums: typeof x.includeLikedAlbums === 'boolean' ? x.includeLikedAlbums : base.includeLikedAlbums,
    includeFeatured: typeof x.includeFeatured === 'boolean' ? x.includeFeatured : base.includeFeatured,
  };
}

export function getTourSettings(db: DB, userId: string): ArtistTourSettings {
  const row = db.prepare('SELECT json FROM artist_tour_settings WHERE user_id=?').get(userId) as { json: string } | undefined;
  try { return normalizeTourSettings(JSON.parse(row?.json || '{}')); } catch { return { ...DEFAULT_TOUR_SETTINGS }; }
}

export function putTourSettings(db: DB, userId: string, input: unknown, now = Date.now()): ArtistTourSettings {
  const settings = normalizeTourSettings(input, getTourSettings(db, userId));
  db.prepare('INSERT INTO artist_tour_settings(user_id,json,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at')
    .run(userId, JSON.stringify(settings), now);
  return settings;
}

const PLACEHOLDERS = new Set(['various artists', 'various', 'unknown artist', 'unknown', 'soundtrack', 'original soundtrack']);
const realArtist = (name: string) => !PLACEHOLDERS.has(name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim());

/** Union of private follows and favorite sources. Primary artist only unless
 * the user opted into featured credits; deduplicated and library constrained. */
export function trackedArtists(db: DB, userId: string, settings = getTourSettings(db, userId)): { id: string; name: string; mbid: string | null }[] {
  const ids = new Set<string>();
  if (settings.includeFollows) for (const r of db.prepare('SELECT artist_id id FROM artist_follows WHERE user_id=?').all(userId) as { id: string }[]) ids.add(r.id);
  const addCredits = (rows: { artist_ids: string }[]) => {
    for (const row of rows) {
      let credits: string[]; try { credits = JSON.parse(row.artist_ids); } catch { continue; }
      for (const id of (settings.includeFeatured ? credits : credits.slice(0, 1))) ids.add(id);
    }
  };
  if (settings.includeLikedTracks) addCredits(db.prepare(`SELECT t.artist_ids FROM likes l JOIN tracks t ON t.id=l.track_id WHERE l.user_id=?`).all(userId) as { artist_ids: string }[]);
  if (settings.includeLikedAlbums) {
    const albums = db.prepare(`SELECT a.artist_id, t.artist_ids FROM album_likes l JOIN albums a ON a.id=l.album_id LEFT JOIN tracks t ON t.album_id=a.id WHERE l.user_id=?`).all(userId) as { artist_id: string | null; artist_ids: string | null }[];
    for (const row of albums) {
      if (row.artist_id) ids.add(row.artist_id);
      else if (row.artist_ids) addCredits([{ artist_ids: row.artist_ids }]);
    }
  }
  if (!ids.size) return [];
  const found: { id: string; name: string; mbid: string | null }[] = [];
  const select = db.prepare('SELECT id,name,mbid FROM artists WHERE id=?');
  for (const id of ids) { const artist = select.get(id) as any; if (artist && realArtist(artist.name)) found.push(artist); }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

export function mutedArtistIds(db: DB, userId: string): Set<string> {
  return new Set((db.prepare('SELECT artist_id FROM artist_tour_mutes WHERE user_id=?').all(userId) as { artist_id: string }[]).map((x) => x.artist_id));
}

const safeHttps = (value: unknown) => {
  if (typeof value !== 'string') return null;
  try { const u = new URL(value); return u.protocol === 'https:' ? value : null; } catch { return null; }
};

export function cacheTourEvents(db: DB, events: EventProviderEvent[], now = Date.now(), ttlMs = 12 * 60 * 60_000): number {
  const put = db.prepare(`INSERT INTO tour_events(provider,provider_event_id,artist_id,starts_at,timezone,venue,city,region,country,latitude,longitude,status,ticket_links_json,event_url,attribution,fetched_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider,provider_event_id,artist_id) DO UPDATE SET starts_at=excluded.starts_at,timezone=excluded.timezone,venue=excluded.venue,city=excluded.city,region=excluded.region,country=excluded.country,latitude=excluded.latitude,longitude=excluded.longitude,status=excluded.status,ticket_links_json=excluded.ticket_links_json,event_url=excluded.event_url,attribution=excluded.attribution,fetched_at=excluded.fetched_at,expires_at=excluded.expires_at`);
  let count = 0;
  db.transaction(() => {
    for (const event of events) {
      const eventUrl = safeHttps(event.eventUrl); if (!eventUrl || !event.id || !event.artistId || !Number.isFinite(Date.parse(event.startsAt)) || !event.venue) continue;
      const ticketLinks = event.ticketLinks.map((x) => ({ url: safeHttps(x.url), source: x.source })).filter((x): x is { url: string; source: typeof event.source } => !!x.url);
      const ttl = event.source === 'bandsintown' ? Math.min(ttlMs, 12 * 60 * 60_000) : Math.min(ttlMs, 24 * 60 * 60_000);
      put.run(event.source, event.id.slice(0, 300), event.artistId, event.startsAt, event.timezone || null, event.venue.slice(0, 300), event.city?.slice(0, 150) || null, event.region?.slice(0, 150) || null, event.country?.slice(0, 100) || null, Number.isFinite(event.latitude) ? event.latitude : null, Number.isFinite(event.longitude) ? event.longitude : null, event.status || 'unknown', JSON.stringify(ticketLinks), eventUrl, event.attribution.slice(0, 200), now, now + ttl);
      count++;
    }
  })();
  return count;
}

export function registerArtistTourRoutes(app: FastifyInstance, db: DB) {
  const auth = { preHandler: (app as any).requireUser };
  app.get('/api/me/tours/settings', auth, async (req) => getTourSettings(db, (req as any).user.id));
  app.put('/api/me/tours/settings', auth, async (req) => putTourSettings(db, (req as any).user.id, (req as any).body));
  app.get('/api/me/tours/tracked-artists', auth, async (req) => {
    const userId = (req as any).user.id;
    return { items: trackedArtists(db, userId, getTourSettings(db, userId)), muted: [...mutedArtistIds(db, userId)] };
  });
  app.put('/api/me/tours/mutes/:artistId', auth, async (req, reply) => {
    if (!db.prepare('SELECT 1 FROM artists WHERE id=?').get((req.params as any).artistId)) return reply.code(404).send({ error: 'no such artist' });
    db.prepare('INSERT OR IGNORE INTO artist_tour_mutes(user_id,artist_id,created_at) VALUES(?,?,?)').run((req as any).user.id, (req.params as any).artistId, Date.now());
    return { muted: true };
  });
  app.delete('/api/me/tours/mutes/:artistId', auth, async (req) => {
    db.prepare('DELETE FROM artist_tour_mutes WHERE user_id=? AND artist_id=?').run((req as any).user.id, (req.params as any).artistId);
    return { muted: false };
  });
  app.get('/api/artists/:id/profile', auth, async (req, reply) => {
    if (!config.artistTours.artistInfoEnabled) return reply.code(404).send({ error: 'artist profiles are disabled' });
    const row = db.prepare(`SELECT p.*, a.name FROM artist_profiles p JOIN artists a ON a.id=p.artist_id WHERE p.artist_id=?`).get((req.params as any).id) as any;
    if (!row) return reply.code(404).send({ error: 'no artist profile available' });
    return { artistId: row.artist_id, name: row.name, mbid: row.mbid, bio: row.bio, bioLanguage: row.bio_language, bioSource: row.bio_source, bioLicense: row.bio_license, area: row.area, formed: row.formed, ended: row.ended, genres: JSON.parse(row.genres_json), links: JSON.parse(row.links_json), image: row.image_hash, attribution: row.attribution, matchStatus: row.match_status, fetchedAt: row.fetched_at, stale: row.expires_at !== null && row.expires_at < Date.now() };
  });
  app.get('/api/artists/:id/tours', auth, async (req, reply) => {
    if (!config.artistTours.toursEnabled) return reply.code(404).send({ error: 'tour dates are disabled' });
    const id = (req.params as any).id as string;
    if (!db.prepare('SELECT 1 FROM artists WHERE id=?').get(id)) return reply.code(404).send({ error: 'no such artist' });
    const events = db.prepare(`SELECT * FROM tour_events WHERE artist_id=? AND julianday(starts_at)>=julianday(?) AND expires_at>? ORDER BY julianday(starts_at) LIMIT 100`).all(id, new Date().toISOString(), Date.now()) as any[];
    return { items: events.map((e) => ({ id: e.provider_event_id, startsAt: e.starts_at, timezone: e.timezone, venue: e.venue, city: e.city, region: e.region, country: e.country, latitude: e.latitude, longitude: e.longitude, status: e.status, ticketLinks: JSON.parse(e.ticket_links_json), eventUrl: e.event_url, attribution: e.attribution, source: e.provider, fetchedAt: e.fetched_at })), lastUpdated: events.length ? Math.max(...events.map((e) => e.fetched_at)) : null };
  });
}
