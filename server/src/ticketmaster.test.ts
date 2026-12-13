import { describe, expect, it, vi } from 'vitest';
import { TicketmasterError, TicketmasterProvider } from './ticketmaster.js';
import { mergeProviderEvents } from './eventProviders.js';

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const mbid = '01234567-89ab-cdef-0123-456789abcdef';
const event = { id: 'event-1', url: 'https://tickets.example/events/1', dates: { start: { dateTime: '2027-01-02T18:00:00Z' }, status: { code: 'onsale' } },
  _embedded: { attractions: [{ id: 'at-1', name: 'Artist' }], venues: [{ name: 'Hall', city: { name: 'Berlin' }, country: { countryCode: 'DE' }, location: { latitude: '52.5', longitude: '13.4' }, timezone: 'Europe/Berlin' }] } };

describe('Ticketmaster Discovery provider', () => {
  it('merges the same show while preserving both source links and attributions', () => {
    const base = { id: 'one', artistId: 'artist', startsAt: '2027-01-02T18:00:00Z', venue: 'Hall', city: 'Berlin', eventUrl: 'https://tickets.test/1' };
    const merged = mergeProviderEvents([
      { ...base, source: 'ticketmaster', attribution: 'Ticketmaster', ticketLinks: [{ source: 'ticketmaster', url: base.eventUrl }] },
      { ...base, id: 'two', source: 'bandsintown', attribution: 'Bandsintown', latitude: 52.5, ticketLinks: [{ source: 'bandsintown', url: 'https://bands.test/e/2?utm_source=api' }] },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].sources).toEqual(['ticketmaster', 'bandsintown']);
    expect(merged[0].attributions).toEqual([{ source: 'ticketmaster', label: 'Ticketmaster' }, { source: 'bandsintown', label: 'Bandsintown' }]);
    expect(merged[0].ticketLinks).toHaveLength(2);
    expect(merged[0].latitude).toBe(52.5);
  });
  it('requires a key only when enabled and will not search without MBID or confirmed attraction ID', async () => {
    expect(() => new TicketmasterProvider({ enabled: true, apiKey: '' })).toThrow(/API key/);
    const disabled = new TicketmasterProvider({ enabled: false, apiKey: '' });
    await expect(disabled.searchArtistEvents({ artistId: 'lib1', artistName: 'Artist' })).rejects.toThrow(/disabled/);
    const provider = new TicketmasterProvider({ enabled: true, apiKey: 'secret', fetch: async () => response({}) as any, sleep: async () => {} });
    await expect(provider.searchArtistEvents({ artistId: 'lib1', artistName: 'Artist' })).resolves.toEqual([]);
  });

  it('matches an attraction only when its MusicBrainz URL and exact name agree', async () => {
    const calls: string[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input); calls.push(url);
      if (url.includes('/attractions.json')) return response({ _embedded: { attractions: [
        { id: 'wrong', name: 'Artist', externalLinks: { musicbrainz: [{ url: `https://musicbrainz.org/artist/${'f'.repeat(8)}-${'f'.repeat(4)}-${'f'.repeat(4)}-${'f'.repeat(4)}-${'f'.repeat(12)}` }] } },
        { id: 'at-1', name: 'Artist', externalLinks: { musicbrainz: [{ url: `https://musicbrainz.org/artist/${mbid}` }] } },
      ] } });
      return response({ _embedded: { events: [event] } });
    });
    const provider = new TicketmasterProvider({ enabled: true, apiKey: 'private', fetch: fetcher as unknown as typeof fetch, sleep: async () => {} });
    const rows = await provider.searchArtistEvents({ artistId: 'lib1', artistName: 'Artist', artistMbid: mbid, countryCode: 'de', city: 'Berlin' });
    expect(rows).toMatchObject([{ id: 'event-1', artistId: 'lib1', venue: 'Hall', city: 'Berlin', country: 'DE', status: 'on_sale', source: 'ticketmaster', attribution: 'Ticketmaster' }]);
    expect(calls).toHaveLength(2);
    expect(calls.every((url) => url.includes('apikey=private'))).toBe(true);
    expect(calls[1]).toContain('attractionId=at-1');
    expect(calls[1]).toContain('countryCode=DE');
  });

  it('uses a saved attraction ID, preserves the returned event URL and rejects unconfirmed event credits', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => { void input; return response({ _embedded: { events: [event, { ...event, id: 'bad', _embedded: { ...event._embedded, attractions: [{ id: 'at-other', name: 'Different Artist' }] } }] } }); });
    const provider = new TicketmasterProvider({ enabled: true, apiKey: 'key', fetch: fetcher as unknown as typeof fetch, sleep: async () => {} });
    const rows = await provider.searchArtistEvents({ artistId: 'lib1', artistName: 'Artist', providerArtistId: 'at-1' });
    expect(rows).toHaveLength(1);
    expect(rows[0].eventUrl).toBe(event.url);
    expect(rows[0].ticketLinks).toEqual([{ url: event.url, source: 'ticketmaster' }]);
    expect(String(fetcher.mock.calls[0][0])).toContain('attractionId=at-1');
  });

  it('disables the provider on a rejected API key and retries throttling responses', async () => {
    const denied = new TicketmasterProvider({ enabled: true, apiKey: 'bad', fetch: async () => response({}, 401) as any, sleep: async () => {} });
    await expect(denied.searchArtistEvents({ artistId: 'a', artistName: 'Artist', providerArtistId: 'tm1' })).rejects.toMatchObject({ disabled: true, status: 401 });
    expect(denied.status.enabled).toBe(false);
    const fetcher = vi.fn().mockResolvedValueOnce(response({}, 429)).mockResolvedValueOnce(response({ _embedded: { events: [event] } }));
    const retry = new TicketmasterProvider({ enabled: true, apiKey: 'key', fetch: fetcher as unknown as typeof fetch, sleep: async () => {} });
    await expect(retry.searchArtistEvents({ artistId: 'a', artistName: 'Artist', providerArtistId: 'at-1' })).resolves.toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps timeout failures generic so credentials and query URLs do not enter errors', async () => {
    const provider = new TicketmasterProvider({ enabled: true, apiKey: 'never-log-this', fetch: async () => { throw new Error('network'); }, sleep: async () => {} });
    await expect(provider.searchArtistEvents({ artistId: 'a', artistName: 'Artist', providerArtistId: 'at-1' })).rejects.toThrow(TicketmasterError);
    await expect(provider.searchArtistEvents({ artistId: 'a', artistName: 'Artist', providerArtistId: 'at-1' })).rejects.not.toThrow(/never-log-this/);
  });
});
