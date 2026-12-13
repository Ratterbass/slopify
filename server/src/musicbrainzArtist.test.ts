import { describe, expect, it, vi } from 'vitest';
import { MusicBrainzArtistProvider, wikipediaBio } from './musicbrainzArtist.js';

const MBID = 'a0e9f4d0-1234-4123-8123-a123456789ab';
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('MusicBrainz artist identity', () => {
  it('accepts a tagged MBID only when its artist name corroborates the local credit', async () => {
    const fetcher = vi.fn(async (url: string) => { void url; return response({ id: MBID, name: 'Tyla', relations: [] }); });
    const provider = new MusicBrainzArtistProvider(fetcher);
    expect(await provider.matchArtist('Tyla', MBID)).toMatchObject({ status: 'matched', mbid: MBID, confidence: 1 });
    expect(await provider.matchArtist('Other Tyla', MBID)).toMatchObject({ status: 'ambiguous', confidence: 0 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][0]).toContain(`/artist/${MBID}`);
  });

  it('requires a high, unique search score and returns collisions as ambiguous', async () => {
    const fetcher = vi.fn(async (url: string) => { void url; return response({ artists: [
      { id: MBID, name: 'Tyla', score: 100 },
      { id: 'b0e9f4d0-1234-4123-8123-a123456789ab', name: 'Tyla', score: 95 },
    ] }); });
    const provider = new MusicBrainzArtistProvider(fetcher);
    const match = await provider.matchArtist('Tyla');
    expect(match.status).toBe('ambiguous');
    expect(match.candidates).toHaveLength(2);
    const url = new URL(fetcher.mock.calls[0][0] as string);
    expect(url.searchParams.get('query')).toContain('Tyla');
  });

  it('extracts attributed plain-text Wikipedia summaries and rejects untrusted article URLs', async () => {
    const fetcher = vi.fn(async () => response({ extract: 'Artist <script>alert(1)</script> bio', title: 'Artist', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Artist' } } }));
    const bio = await wikipediaBio('Artist', 'en', fetcher);
    expect(bio?.text).toBe('Artist bio');
    expect(bio?.license).toBe('CC BY-SA');
    expect(bio?.attribution).toContain('https://en.wikipedia.org/wiki/Artist');
    const bad = await wikipediaBio('Artist', 'en', async () => response({ extract: 'bad', content_urls: { desktop: { page: 'https://evil.example/bio' } } }));
    expect(bad).toBeNull();
  });
});
