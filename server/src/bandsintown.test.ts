import { describe, expect, it, vi } from 'vitest';
import { BandsintownError, BandsintownProvider } from './bandsintown.js';

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const make = (fetchImpl: typeof fetch, overrides: Partial<ConstructorParameters<typeof BandsintownProvider>[0]> = {}) => new BandsintownProvider({
  enabled: true, appId: 'private-app-id', permissionAcknowledged: true, fetch: fetchImpl,
  sleep: async () => {}, ...overrides,
});

describe('Bandsintown permission-gated provider', () => {
  it('refuses startup when app id or explicit permission acknowledgement is missing', () => {
    expect(() => new BandsintownProvider({ enabled: true, appId: '', permissionAcknowledged: true })).toThrow(/app_id/);
    expect(() => new BandsintownProvider({ enabled: true, appId: 'id', permissionAcknowledged: false })).toThrow(/acknowledgement/);
    expect(new BandsintownProvider({ enabled: false, appId: '', permissionAcknowledged: false }).status.enabled).toBe(false);
  });

  it('encodes artist names as one path segment, including reserved punctuation and Unicode', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => { void input; return response({ id: 'bt1', name: 'A/B? * “雪”', tracker_count: 7 }); });
    const provider = make(fetcher as unknown as typeof fetch);
    await provider.lookupArtist('A/B? * “雪”');
    const url = fetcher.mock.calls[0][0] as unknown as string;
    expect(url).toContain('/artists/A%2FB%3F%20%2A%20%E2%80%9C%E9%9B%AA%E2%80%9D/');
    expect(url).toContain('app_id=private-app-id');
  });

  it('keeps returned Bandsintown event and offer URLs exactly intact', async () => {
    const eventUrl = 'https://www.bandsintown.com/e/1?app_id=a&came_from=267&utm_source=public_api';
    const ticketUrl = 'https://www.bandsintown.com/t/2?app_id=a&came_from=267&utm_campaign=ticket';
    const provider = make(async () => response([{ id: 'e1', datetime: '2027-01-02T20:00:00', url: eventUrl, venue: { name: 'The Venue', city: 'Berlin', latitude: '52.5' }, offers: [{ url: ticketUrl }] }]) as any);
    const [event] = await provider.events('Artist', 'artist-1');
    expect(event).toMatchObject({ eventUrl, ticketUrls: [ticketUrl], artistId: 'artist-1', source: 'bandsintown', attribution: 'Bandsintown', latitude: 52.5 });
  });

  it('does not trust same-name identity without corroboration', async () => {
    const provider = make(async () => response({ id: 'x', name: 'The National', mbid: 'different', tracker_count: 9 }) as any);
    expect((await provider.lookupArtist('The National', 'expected')).confidence).toBe(0.58);
    expect((await provider.lookupArtist('The National', undefined, ['The National EP'])).confidence).toBe(0.82);
    expect((await provider.lookupArtist('The National', 'different')).confidence).toBe(1);
  });

  it('does not query artists outside a permission allowlist', async () => {
    const fetcher = vi.fn();
    const provider = make(fetcher as unknown as typeof fetch, { artistAllowlist: ['Allowed Artist'] });
    await expect(provider.events('Other Artist')).rejects.toThrow(/allowlist/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('treats 404 as not found and disables itself after an invalid app id', async () => {
    const notFound = make(async () => response({}, 404) as any);
    await expect(notFound.lookupArtist('Missing')).rejects.toMatchObject({ status: 404 });
    const denied = make(async () => response({}, 403) as any);
    await expect(denied.lookupArtist('Artist')).rejects.toMatchObject({ disabled: true, status: 403 });
    expect(denied.status.enabled).toBe(false);
    await expect(denied.lookupArtist('Artist')).rejects.toThrow(/disabled/);
  });

  it('retries 429/5xx and rejects redirects/non-JSON', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({}, 429)).mockResolvedValueOnce(response({ id: 'a', name: 'Artist' }));
    await expect(make(fetcher as unknown as typeof fetch).lookupArtist('Artist')).resolves.toMatchObject({ id: 'a' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const html = make(async () => new Response('<html/>', { headers: { 'content-type': 'text/html' } }) as any);
    await expect(html.lookupArtist('Artist')).rejects.toThrow(/non-JSON/);
  });

  it('opens a short circuit after repeated failed request cycles', async () => {
    const fetcher = vi.fn(async () => response({}, 503));
    const provider = make(fetcher as unknown as typeof fetch);
    for (let i = 0; i < 3; i++) await expect(provider.lookupArtist('Artist')).rejects.toBeInstanceOf(BandsintownError);
    const calls = fetcher.mock.calls.length;
    await expect(provider.lookupArtist('Artist')).rejects.toThrow(/circuit is open/);
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it('spaces provider calls at a conservative maximum of one request per second', async () => {
    const waits: number[] = [];
    const provider = new BandsintownProvider({ enabled: true, appId: 'id', permissionAcknowledged: true,
      fetch: async () => response({ id: 'a', name: 'Artist' }), sleep: async (ms) => { waits.push(ms); } });
    await provider.lookupArtist('Artist');
    await provider.lookupArtist('Artist');
    expect(waits.some((ms) => ms >= 900 && ms <= 1000)).toBe(true);
  });

  it('implements the common event-provider contract only after MBID corroboration', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      return fetcher.mock.calls.length === 1
        ? response({ id: 'bt-artist', name: 'Artist', mbid: '01234567-89ab-cdef-0123-456789abcdef' })
        : response([{ id: 'bt-event', datetime: '2027-01-02T18:00:00', url: 'https://www.bandsintown.com/e/1?app_id=x&utm_source=public_api', venue: { name: 'Hall' }, offers: [] }]);
    });
    const provider = make(fetcher as unknown as typeof fetch);
    const rows = await provider.searchArtistEvents({ artistId: 'lib-a', artistName: 'Artist', artistMbid: '01234567-89ab-cdef-0123-456789abcdef' });
    expect(rows).toMatchObject([{ artistId: 'lib-a', source: 'bandsintown', attribution: 'Bandsintown', ticketLinks: [] }]);
  });
});
