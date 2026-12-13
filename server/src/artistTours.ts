import type { DB } from './db.js';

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
