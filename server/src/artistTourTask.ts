import type { DB } from './db.js';
import type { EventProvider } from './eventProviders.js';
import { mergeProviderEvents } from './eventProviders.js';
import type { BandsintownProvider } from './bandsintown.js';
import type { MusicBrainzArtistProvider } from './musicbrainzArtist.js';
import { wikipediaBio } from './musicbrainzArtist.js';
import { getTourSettings, trackedArtists, cacheTourEvents } from './artistTours.js';
import type { TaskCtx, TaskDef } from './tasks.js';
import { config } from './config.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const kv = (db: DB, key: string) => (db.prepare('SELECT v FROM kv WHERE k=?').get(key) as { v: string } | undefined)?.v;
const setKv = (db: DB, key: string, value: string) => db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(key, value);

export type ArtistTourTaskOptions = {
  db: DB;
  musicBrainz: MusicBrainzArtistProvider;
  eventProviders: EventProvider[];
  bandsintown?: BandsintownProvider;
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  enabled?: { profiles: boolean; tours: boolean };
};

const profileFeature = (o: ArtistTourTaskOptions) => o.enabled?.profiles ?? config.artistTours.artistInfoEnabled;
const toursFeature = (o: ArtistTourTaskOptions) => o.enabled?.tours ?? config.artistTours.toursEnabled;

async function enrichArtist(o: ArtistTourTaskOptions, artist: { id: string; name: string; mbid: string | null }, ctx: TaskCtx): Promise<{ profiles: number; events: number }> {
  const { db } = o; const now = (o.now ?? Date.now)();
  let mbid = artist.mbid || (db.prepare("SELECT external_id FROM artist_external_ids WHERE artist_id=? AND provider='musicbrainz' AND match_status IN ('matched','manual')").get(artist.id) as any)?.external_id || null;
  let info: Awaited<ReturnType<MusicBrainzArtistProvider['artist']>> = null;
  let profiles = 0, events = 0;
  if (profileFeature(o)) {
    const old = db.prepare('SELECT expires_at FROM artist_profiles WHERE artist_id=?').get(artist.id) as { expires_at: number | null } | undefined;
    if (!old || !old.expires_at || old.expires_at <= now) {
      if (!mbid) {
        const albums = (db.prepare('SELECT name FROM albums WHERE artist_id=? ORDER BY added_at DESC LIMIT 20').all(artist.id) as { name: string }[]).map((x) => x.name);
        const match = await o.musicBrainz.matchArtist(artist.name, undefined, albums);
        db.prepare(`INSERT INTO artist_profiles(artist_id,mbid,genres_json,links_json,fetched_at,expires_at,match_status)
          VALUES(?,?, '[]','[]',?,?,?) ON CONFLICT(artist_id) DO UPDATE SET mbid=excluded.mbid,fetched_at=excluded.fetched_at,expires_at=excluded.expires_at,match_status=excluded.match_status`)
          .run(artist.id, match.mbid || null, now, now + 7 * 86400_000, match.status);
        if (match.status === 'matched' && match.mbid) {
          mbid = match.mbid;
          db.prepare('UPDATE artists SET mbid=COALESCE(mbid,?) WHERE id=? AND (mbid IS NULL OR mbid=?)').run(mbid, artist.id, mbid);
          db.prepare(`INSERT OR IGNORE INTO artist_external_ids(artist_id,provider,external_id,match_status,confidence,updated_at) VALUES(?,'musicbrainz',?,'matched',?,?)`).run(artist.id, mbid, match.confidence, now);
        }
        profiles++;
      }
      if (mbid) {
        info = await o.musicBrainz.artist(mbid);
        if (info) {
          const fetcher = o.fetch ?? fetch;
          const bio = info.wikipediaTitle ? await wikipediaBio(info.wikipediaTitle, 'en', fetcher) : null;
          const attribution = [
            `MusicBrainz artist ${info.mbid} (https://musicbrainz.org/artist/${info.mbid})`,
            bio?.attribution,
          ].filter(Boolean).join(' · ');
          db.prepare(`INSERT INTO artist_profiles(artist_id,mbid,bio,bio_language,bio_source,bio_license,area,formed,ended,genres_json,links_json,attribution,fetched_at,expires_at,match_status)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'matched') ON CONFLICT(artist_id) DO UPDATE SET mbid=excluded.mbid,bio=excluded.bio,bio_language=excluded.bio_language,bio_source=excluded.bio_source,bio_license=excluded.bio_license,area=excluded.area,formed=excluded.formed,ended=excluded.ended,genres_json=excluded.genres_json,links_json=excluded.links_json,attribution=excluded.attribution,fetched_at=excluded.fetched_at,expires_at=excluded.expires_at,match_status='matched'`)
            .run(artist.id, info.mbid, bio?.text || null, bio?.language || null, bio?.articleUrl || null, bio?.license || null, info.area || null, info.begin || null, info.end || null, JSON.stringify(info.genres), JSON.stringify(info.links), attribution, now, now + 30 * 86400_000);
          profiles++;
        }
      }
    } else if (mbid) info = await o.musicBrainz.artist(mbid);
  }

  if (toursFeature(o) && o.eventProviders.some((p) => p.status.enabled)) {
    const eventRows = (db.prepare('SELECT name FROM albums WHERE artist_id=? ORDER BY added_at DESC LIMIT 20').all(artist.id) as { name: string }[]).map((x) => x.name);
    let bandsintownId = (db.prepare("SELECT external_id FROM artist_external_ids WHERE artist_id=? AND provider='bandsintown' AND match_status IN ('matched','manual')").get(artist.id) as any)?.external_id as string | undefined;
    if (!bandsintownId && o.bandsintown?.status.enabled) {
      try {
        const match = await o.bandsintown.lookupArtist(artist.name, mbid || undefined, eventRows, artist.id);
        if (match.confidence >= 0.9) {
          bandsintownId = match.id;
          db.prepare(`INSERT INTO artist_external_ids(artist_id,provider,external_id,match_status,confidence,updated_at) VALUES(?,'bandsintown',?,'matched',?,?)
            ON CONFLICT(artist_id,provider) DO UPDATE SET external_id=excluded.external_id,match_status='matched',confidence=excluded.confidence,updated_at=excluded.updated_at`).run(artist.id, bandsintownId, match.confidence, now);
        }
      } catch (error) { ctx.log(`Bandsintown lookup failed (${(error as any)?.status || 'network'}); provider state=${o.bandsintown.status.enabled ? 'enabled' : 'disabled'}`); }
    }
    const providers = o.eventProviders.filter((p) => p.status.enabled);
    for (const provider of providers) {
      if (provider.source === 'bandsintown' && !bandsintownId) continue;
      const old = db.prepare('SELECT MAX(fetched_at) at FROM tour_events WHERE artist_id=? AND provider=?').get(artist.id, provider.source) as { at: number | null };
      if (old.at && now - old.at < 12 * 60 * 60_000) continue;
      try {
        const fresh = await provider.searchArtistEvents({ artistId: artist.id, artistName: artist.name, artistMbid: mbid || undefined, providerArtistId: provider.source === 'bandsintown' ? bandsintownId : undefined });
        const eventsToStore = mergeProviderEvents(fresh);
        db.prepare('UPDATE tour_events SET expires_at=? WHERE artist_id=? AND provider=?').run(now, artist.id, provider.source);
        events += cacheTourEvents(db, eventsToStore, now);
      } catch (error) {
        // Keep the last good provider cache on failure and let the next scheduled
        // task retry; errors deliberately omit artist names, URLs and secrets.
        ctx.log(`${provider.source} refresh failed (${(error as any)?.status || 'network'})`);
      }
    }
  }
  return { profiles, events };
}

export function artistTourTask(o: ArtistTourTaskOptions): TaskDef {
  return {
    id: 'artist-tours', name: 'Artist profiles and tour dates',
    description: 'Refresh profiles and events for artists users follow or have favorited',
    schedule: { mode: 'interval', hours: 24 },
    settings: [{ key: 'maxArtists', label: 'Artists per run', type: 'number', min: 1, max: 500, default: 100 }],
    run: async (ctx) => {
      if (!profileFeature(o) && !toursFeature(o)) return 'Disabled by ARTIST_INFO_ENABLED and TOURS_ENABLED';
      const userIds = (o.db.prepare('SELECT id FROM users ORDER BY id').all() as { id: string }[]).map((x) => x.id);
      const all = new Map<string, { id: string; name: string; mbid: string | null }>();
      for (const userId of userIds) for (const artist of trackedArtists(o.db, userId, getTourSettings(o.db, userId))) all.set(artist.id, artist);
      const artists = [...all.values()].sort((a, b) => a.id.localeCompare(b.id));
      if (!artists.length) return 'No users currently track or favorite artists';
      const max = ctx.setting<number>('maxArtists');
      const offset = Number(kv(o.db, 'artist-tours:cursor') || '0') % artists.length;
      const batch = Array.from({ length: Math.min(max, artists.length) }, (_, i) => artists[(offset + i) % artists.length]);
      let profileCount = 0, eventCount = 0, failed = 0;
      for (let i = 0; i < batch.length; i++) {
        const artist = batch[i]; ctx.step(`Refreshing artist ${i + 1} of ${batch.length}`, Math.round(i / batch.length * 100));
        try { const result = await enrichArtist(o, artist, ctx); profileCount += result.profiles; eventCount += result.events; }
        catch { failed++; ctx.log('Artist refresh failed (provider unavailable or data rejected)'); }
        if (i + 1 < batch.length) await (o.wait ?? sleep)(200 + Math.floor((o.random ?? Math.random)() * 800));
      }
      setKv(o.db, 'artist-tours:cursor', String((offset + batch.length) % artists.length));
      o.db.prepare('DELETE FROM tour_events WHERE starts_at < ? AND expires_at < ?').run(new Date((o.now ?? Date.now)() - 3 * 86400_000).toISOString(), (o.now ?? Date.now)() - 30 * 86400_000);
      return `Processed ${batch.length} of ${artists.length} tracked artists; ${profileCount} profile updates, ${eventCount} event updates, ${failed} failures`;
    },
  };
}
