import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { cacheTourEvents, getTourSettings, normalizeTourSettings, putTourSettings, trackedArtists } from './artistTours.js';
import { artistId } from './ids.js';

describe('private concert preferences and tracked artists', () => {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-tours-')));
  const now = Date.now();
  const setup = () => {
    db.prepare("INSERT OR IGNORE INTO users(id,name,pass_hash,created) VALUES('u','user','x',?)").run(now);
    db.prepare("INSERT OR IGNORE INTO albums(id,name,artist_id,artist,dir,added_at,sort_name) VALUES('a','Album',?,'Tyla','/music',?,'album')").run(artistId('Tyla'), now);
    const insertArtist = db.prepare('INSERT OR IGNORE INTO artists(id,name,sort_name) VALUES(?,?,?)');
    for (const name of ['Tyla', 'Gunna', 'Various Artists']) insertArtist.run(artistId(name), name, name.toLowerCase());
    db.prepare(`INSERT OR IGNORE INTO tracks(id,path,mtime,size,title,artist,artists,artist_ids,album_id,album,album_artist,added_at)
      VALUES('t','/music/t.mp3',0,1,'Song','Tyla, Gunna', '["Tyla","Gunna"]', ?, 'a','Album','Tyla',?)`).run(JSON.stringify([artistId('Tyla'), artistId('Gunna')]), now);
  };
  beforeEach(setup);

  it('validates regions and supports clearing a saved city', () => {
    expect(normalizeTourSettings({ countryCode: 'USA', city: '  Berlin  ', radiusKm: 2000 })).toMatchObject({ countryCode: null, city: 'Berlin', radiusKm: 1000 });
    putTourSettings(db, 'u', { countryCode: 'DE', city: 'Berlin' }, now);
    expect(putTourSettings(db, 'u', { city: '' }, now).city).toBeNull();
    expect(getTourSettings(db, 'u').countryCode).toBe('DE');
  });

  it('unions source preferences, defaults to primary credits, and excludes placeholders', () => {
    const tyla = artistId('Tyla'), gunna = artistId('Gunna'), various = artistId('Various Artists');
    db.prepare('INSERT INTO artist_follows(user_id,artist_id,at) VALUES(?,?,?)').run('u', gunna, now);
    db.prepare('INSERT INTO likes(user_id,track_id,at) VALUES(?,?,?)').run('u', 't', now);
    db.prepare("INSERT INTO artist_follows(user_id,artist_id,at) VALUES('u',?,?)").run(various, now);
    expect(trackedArtists(db, 'u').map((x) => x.id).sort()).toEqual([gunna, tyla].sort());
    expect(trackedArtists(db, 'u', { ...getTourSettings(db, 'u'), includeFollows: false, includeFeatured: true }).map((x) => x.id).sort()).toEqual([gunna, tyla].sort());
    expect(trackedArtists(db, 'u', { ...getTourSettings(db, 'u'), includeFollows: false, includeLikedTracks: false }).map((x) => x.id)).toEqual([]);
  });

  it('caches only secure event and ticket URLs with bounded retention', () => {
    const count = cacheTourEvents(db, [
      { id: 'show', artistId: artistId('Tyla'), startsAt: '2027-01-02T20:00:00Z', venue: 'Hall', eventUrl: 'https://tickets.example/show', attribution: 'Ticketmaster', source: 'ticketmaster', ticketLinks: [{ source: 'ticketmaster', url: 'https://tickets.example/tickets' }] },
      { id: 'bad', artistId: artistId('Tyla'), startsAt: '2027-01-03T20:00:00Z', venue: 'Hall', eventUrl: 'http://unsafe.example/show', attribution: 'Ticketmaster', source: 'ticketmaster', ticketLinks: [] },
    ], now, 7 * 86400000);
    expect(count).toBe(1);
    const row = db.prepare('SELECT event_url,ticket_links_json,expires_at FROM tour_events WHERE provider_event_id=?').get('show') as any;
    expect(row.event_url).toBe('https://tickets.example/show');
    expect(JSON.parse(row.ticket_links_json)[0].url).toBe('https://tickets.example/tickets');
    expect(row.expires_at).toBe(now + 86400000);
  });
});
