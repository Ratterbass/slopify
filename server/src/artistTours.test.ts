import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { cacheTourEvents, getTourSettings, normalizeTourSettings, putTourSettings, trackedArtists, upcomingConcerts } from './artistTours.js';
import { artistId } from './ids.js';

describe('private concert preferences and tracked artists', () => {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-tours-')));
  const now = Date.now();
  const setup = () => {
    db.prepare("INSERT OR IGNORE INTO users(id,name,pass_hash,created) VALUES('u','user','x',?)").run(now);
    db.prepare("INSERT OR IGNORE INTO users(id,name,pass_hash,created) VALUES('u2','second','x',?)").run(now);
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

  it('filters upcoming events by private region, distance and mute, and merges sources', () => {
    putTourSettings(db, 'u', { countryCode: 'DE', city: 'Berlin', latitude: 52.52, longitude: 13.405, radiusKm: 100 }, now);
    db.prepare('INSERT INTO artist_follows(user_id,artist_id,at) VALUES(?,?,?)').run('u', artistId('Tyla'), now);
    const event = (id: string, source: 'ticketmaster' | 'bandsintown', city: string, latitude: number, eventUrl: string) => ({ id, artistId: artistId('Tyla'), startsAt: '2027-01-02T20:00:00Z', venue: 'Arena', city, country: 'Germany', latitude, longitude: 13.4, eventUrl, attribution: source, source, ticketLinks: [{ source, url: `https://${source}.example/ticket` }] });
    cacheTourEvents(db, [event('tm', 'ticketmaster', 'Berlin', 52.51, 'https://ticketmaster.example/show'), event('bi', 'bandsintown', 'Berlin', 52.51, 'https://bandsintown.example/show'), event('far', 'ticketmaster', 'Munich', 48.13, 'https://ticketmaster.example/far')], now);
    const result = upcomingConcerts(db, 'u', now);
    expect(result.total).toBe(1);
    expect(result.groups[0].month).toBe('2027-01');
    expect(result.items[0].sources).toEqual(expect.arrayContaining(['ticketmaster', 'bandsintown']));
    expect(result.items[0].ticketLinks).toHaveLength(2);
    db.prepare('INSERT INTO artist_tour_mutes(user_id,artist_id,created_at) VALUES(?,?,?)').run('u', artistId('Tyla'), now);
    expect(upcomingConcerts(db, 'u', now).total).toBe(0);
  });

  it('isolates tracked artists, location, and mutes between users', () => {
    const tyla = artistId('Tyla');
    db.prepare("DELETE FROM artist_follows WHERE user_id IN ('u','u2')").run();
    db.prepare("DELETE FROM artist_tour_mutes WHERE user_id IN ('u','u2')").run();
    db.prepare('DELETE FROM tour_events').run();
    putTourSettings(db, 'u', { worldwide: true }, now);
    putTourSettings(db, 'u2', { worldwide: true }, now);
    db.prepare('INSERT OR IGNORE INTO artist_follows(user_id,artist_id,at) VALUES(?,?,?)').run('u', tyla, now);
    cacheTourEvents(db, [{ id: 'private-show', artistId: tyla, startsAt: '2027-01-02T20:00:00Z', venue: 'Arena', city: 'Berlin', country: 'Germany', eventUrl: 'https://tickets.example/show', attribution: 'Ticketmaster', source: 'ticketmaster', ticketLinks: [] }], now);
    expect(upcomingConcerts(db, 'u', now).total).toBe(1);
    expect(upcomingConcerts(db, 'u2', now).total).toBe(0);
    db.prepare('INSERT OR IGNORE INTO artist_follows(user_id,artist_id,at) VALUES(?,?,?)').run('u2', tyla, now);
    db.prepare('INSERT OR IGNORE INTO artist_tour_mutes(user_id,artist_id,created_at) VALUES(?,?,?)').run('u', tyla, now);
    expect(upcomingConcerts(db, 'u', now).total).toBe(0);
    expect(upcomingConcerts(db, 'u2', now).total).toBe(1);
  });
});
