import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { artistTourTask } from './artistTourTask.js';
import { artistId } from './ids.js';
import type { MusicBrainzArtistProvider } from './musicbrainzArtist.js';
import type { EventProvider } from './eventProviders.js';

describe('artist profile and event refresh task', () => {
  it('refreshes only tracked artists and stores profile identity and attributed events', async () => {
    const now = Date.now(); const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-tour-task-')));
    db.prepare("INSERT INTO users(id,name,pass_hash,created) VALUES('u','user','x',?)").run(now);
    db.prepare('INSERT INTO artists(id,name,sort_name) VALUES(?,?,?)').run(artistId('Tyla'), 'Tyla', 'tyla');
    db.prepare('INSERT INTO artist_follows(user_id,artist_id,at) VALUES(?,?,?)').run('u', artistId('Tyla'), now);
    const mbid = 'a0e9f4d0-1234-4123-8123-a123456789ab';
    const musicBrainz = {
      matchArtist: vi.fn(async () => ({ status: 'matched' as const, mbid, confidence: 0.9, candidates: [] })),
      artist: vi.fn(async () => ({ mbid, name: 'Tyla', genres: ['pop'], links: [], area: 'South Africa', begin: '2002' })),
    } as unknown as MusicBrainzArtistProvider;
    const eventProvider = {
      source: 'ticketmaster', status: { enabled: true },
      searchArtistEvents: vi.fn(async () => [{ id: 'show-1', artistId: artistId('Tyla'), startsAt: '2027-01-02T20:00:00Z', venue: 'Hall', eventUrl: 'https://tickets.example/show', attribution: 'Ticketmaster', source: 'ticketmaster' as const, ticketLinks: [{ source: 'ticketmaster' as const, url: 'https://tickets.example/tickets' }] }]),
    } as unknown as EventProvider;
    const task = artistTourTask({ db, enabled: { profiles: true, tours: true }, musicBrainz, eventProviders: [eventProvider], wait: async () => {}, now: () => now });
    const summary = await task.run({ step: () => {}, log: () => {}, setting: <T>() => 10 as T });
    expect(summary).toContain('1 of 1 tracked artists');
    expect(musicBrainz.matchArtist).toHaveBeenCalledTimes(1);
    expect(eventProvider.searchArtistEvents).toHaveBeenCalledWith(expect.objectContaining({ artistId: artistId('Tyla'), artistMbid: mbid }));
    expect(db.prepare('SELECT mbid,match_status FROM artist_profiles WHERE artist_id=?').get(artistId('Tyla'))).toMatchObject({ mbid, match_status: 'matched' });
    expect(db.prepare('SELECT external_id FROM artist_external_ids WHERE artist_id=?').get(artistId('Tyla'))).toMatchObject({ external_id: mbid });
    expect(db.prepare('SELECT event_url FROM tour_events WHERE provider_event_id=?').get('show-1')).toMatchObject({ event_url: 'https://tickets.example/show' });
  });
});
