export type ArtistIdentityMatch = { status: 'matched' | 'ambiguous' | 'not_found'; mbid?: string; confidence: number; candidates: { mbid: string; name: string; disambiguation?: string; score: number }[] };
export type MusicBrainzArtist = { mbid: string; name: string; disambiguation?: string; area?: string; begin?: string; end?: string; genres: string[]; links: { label: string; url: string }[]; wikipediaTitle?: string };
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const MB_HOST = 'https://musicbrainz.org/ws/2';
const UA = 'Slopify/0.1 (https://github.com/Ratterbass/slopify; self-hosted music server)';
const norm = (s: string) => s.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const validMbid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
const stripControls = (s: string) => [...s].map((c) => { const n = c.codePointAt(0)!; return n >= 32 && n !== 127 ? c : ' '; }).join('');

/** Fixed-host MusicBrainz client. It serializes every request to respect the
 * documented one-request-per-second limit and rejects redirects. */
export class MusicBrainzArtistProvider {
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequest = 0;
  private failures = 0;
  private openUntil = 0;
  constructor(private readonly request: Fetch = (url, init) => fetch(url, init)) {}

  private get(url: URL): Promise<any> {
    if (url.origin !== 'https://musicbrainz.org') return Promise.reject(new Error('MusicBrainz host is fixed'));
    const job = this.queue.then(async () => {
      if (Date.now() < this.openUntil) throw new Error('MusicBrainz circuit is open');
      const delay = Math.max(0, 1000 - (Date.now() - this.lastRequest));
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      this.lastRequest = Date.now();
      try {
        const response = await this.request(url.toString(), { headers: { accept: 'application/json', 'user-agent': UA }, signal: AbortSignal.timeout(10000), redirect: 'error' });
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`MusicBrainz returned ${response.status}`);
        const length = Number(response.headers.get('content-length') || 0);
        if (length > 2_000_000) throw new Error('MusicBrainz response exceeds 2 MB');
        const text = await response.text();
        if (text.length > 2_000_000) throw new Error('MusicBrainz response exceeds 2 MB');
        const body = JSON.parse(text);
        this.failures = 0;
        return body;
      } catch (error) {
        if (++this.failures >= 3) { this.openUntil = Date.now() + 60_000; this.failures = 0; }
        throw error;
      }
    });
    this.queue = job.then(() => undefined, () => undefined);
    return job;
  }

  async matchArtist(name: string, taggedMbid?: string, libraryAlbums: string[] = []): Promise<ArtistIdentityMatch> {
    name = name.trim().slice(0, 300);
    if (!name) return { status: 'not_found', confidence: 0, candidates: [] };
    if (taggedMbid && validMbid(taggedMbid)) {
      const artist = await this.artist(taggedMbid);
      if (artist && norm(artist.name) === norm(name)) return { status: 'matched', mbid: artist.mbid, confidence: 1, candidates: [{ mbid: artist.mbid, name: artist.name, disambiguation: artist.disambiguation, score: 100 }] };
      // A tag identity that contradicts the local credit is not silently trusted.
      return { status: artist ? 'ambiguous' : 'not_found', confidence: 0, candidates: artist ? [{ mbid: artist.mbid, name: artist.name, disambiguation: artist.disambiguation, score: 0 }] : [] };
    }
    const url = new URL(`${MB_HOST}/artist`);
    url.searchParams.set('query', `artist:"${name.replace(/["\\]/g, ' ')}"`);
    url.searchParams.set('fmt', 'json'); url.searchParams.set('limit', '25');
    const data = await this.get(url);
    const albums = new Set(libraryAlbums.map(norm));
    const candidates = (Array.isArray(data?.artists) ? data.artists : []).filter((x: any) => typeof x.id === 'string' && validMbid(x.id)).map((x: any) => {
      const exact = norm(String(x.name || '')) === norm(name);
      const rawScore = Math.max(0, Math.min(1, Number(x.score || 0) / 100));
      const confidence = Math.min(1, rawScore * 0.7 + (exact ? 0.25 : 0));
      return { mbid: x.id as string, name: String(x.name || ''), disambiguation: typeof x.disambiguation === 'string' ? x.disambiguation : undefined, score: confidence };
    }).sort((a: any, b: any) => b.score - a.score);
    // Library album titles provide useful corroboration, but only query a few
    // leading candidates and only when a local album can be checked.
    if (albums.size) for (const candidate of candidates.slice(0, 3)) {
      const releases = new URL(`${MB_HOST}/release-group`);
      releases.searchParams.set('artist', candidate.mbid); releases.searchParams.set('fmt', 'json'); releases.searchParams.set('limit', '100');
      const result = await this.get(releases);
      const titleMatch = (Array.isArray(result?.['release-groups']) ? result['release-groups'] : []).some((r: any) => albums.has(norm(String(r.title || ''))));
      if (titleMatch) candidate.score = Math.min(1, candidate.score + 0.08);
    }
    candidates.sort((a: any, b: any) => b.score - a.score);
    const first = candidates[0]; const next = candidates[1];
    if (!first) return { status: 'not_found', confidence: 0, candidates: [] };
    if (first.score >= 0.82 && (!next || first.score - next.score >= 0.12)) return { status: 'matched', mbid: first.mbid, confidence: first.score, candidates };
    return { status: 'ambiguous', confidence: first.score, candidates };
  }

  async artist(mbid: string): Promise<MusicBrainzArtist | null> {
    if (!validMbid(mbid)) return null;
    const url = new URL(`${MB_HOST}/artist/${mbid}`);
    url.searchParams.set('fmt', 'json'); url.searchParams.set('inc', 'url-rels+artist-rels+aliases+tags');
    const x = await this.get(url); if (!x || x.id !== mbid) return null;
    const links: MusicBrainzArtist['links'] = [];
    let wikipediaTitle: string | undefined;
    for (const rel of Array.isArray(x.relations) ? x.relations : []) {
      const raw = typeof rel.url?.resource === 'string' ? rel.url.resource : '';
      if (!/^https:\/\//i.test(raw)) continue;
      const host = new URL(raw).hostname.toLowerCase();
      if (!['wikipedia.org', 'wikidata.org', 'allmusic.com', 'discogs.com', 'bandcamp.com', 'soundcloud.com', 'youtube.com', 'youtube-nocookie.com', 'musicbrainz.org'].some((h) => host === h || host.endsWith(`.${h}`))) continue;
      const label = String(rel.type || 'Link'); links.push({ label, url: raw });
      if (!wikipediaTitle && host.endsWith('wikipedia.org')) wikipediaTitle = decodeURIComponent(new URL(raw).pathname.split('/').slice(2).join('/')).replace(/_/g, ' ');
    }
    const life = x['life-span'] || {};
    return { mbid: x.id, name: String(x.name || ''), disambiguation: x.disambiguation || undefined, area: x.area?.name || x['begin-area']?.name || undefined, begin: life.begin || undefined, end: life.end || undefined, genres: (Array.isArray(x.tags) ? x.tags : []).filter((t: any) => Number(t.count || 0) > 0).sort((a: any, b: any) => b.count - a.count).slice(0, 12).map((t: any) => String(t.name)), links, wikipediaTitle };
  }
}

export type WikiBio = { text: string; language: string; articleUrl: string; license: 'CC BY-SA'; attribution: string };

/** Wikipedia's summary endpoint supplies plain text extracts. Article text is
 * retained with its license and source so clients can render attribution. */
export async function wikipediaBio(title: string, preferredLanguage = 'en', request: Fetch = (url, init) => fetch(url, init)): Promise<WikiBio | null> {
  const safeTitle = title.trim().replace(/\s+/g, '_').slice(0, 250);
  if (!safeTitle || safeTitle !== stripControls(safeTitle)) return null;
  const languages = [...new Set([preferredLanguage.toLowerCase(), 'en'])].filter((x) => /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(x));
  for (const language of languages) {
    const url = new URL(`https://${language}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(safeTitle)}`);
    let response: Response;
    try { response = await request(url.toString(), { headers: { accept: 'application/json', 'user-agent': UA }, signal: AbortSignal.timeout(8000), redirect: 'error' }); }
    catch { continue; }
    if (response.status === 404) continue;
    if (!response.ok) continue;
    const size = Number(response.headers.get('content-length') || 0);
    if (size > 512_000) continue;
    let body: any;
    try { const text = await response.text(); if (text.length > 512_000) continue; body = JSON.parse(text); } catch { continue; }
    if (typeof body.extract !== 'string' || typeof body.content_urls?.desktop?.page !== 'string') continue;
    const text = stripControls(body.extract.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim().slice(0, 12000);
    if (!text || !/^https:\/\//.test(body.content_urls.desktop.page)) continue;
    const articleUrl = body.content_urls.desktop.page;
    try { if (new URL(articleUrl).hostname.toLowerCase() !== `${language}.wikipedia.org`) continue; } catch { continue; }
    return { text, language, articleUrl, license: 'CC BY-SA', attribution: `${String(body.title || title).slice(0, 300)} — Wikipedia, CC BY-SA, ${articleUrl}` };
  }
  return null;
}
