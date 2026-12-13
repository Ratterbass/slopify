import type { EventProvider, EventProviderEvent, EventSearch } from './eventProviders.js';

export type TicketmasterOptions = { enabled: boolean; apiKey: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; timeoutMs?: number };
export class TicketmasterError extends Error { constructor(message: string, readonly status?: number, readonly disabled = false) { super(message); } }
const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const str = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const num = (v: unknown): number | undefined => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : undefined; };
const exactName = (a: string, b: string) => a.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim() === b.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
const mbidFromUrl = (v: string) => /musicbrainz\.org\/artist\/([0-9a-f-]{36})/i.exec(v)?.[1]?.toLowerCase();

/** Fixed-host Discovery API adapter. It never follows redirects and only
 * accepts attractions that carry the library artist's MusicBrainz URL. */
export class TicketmasterProvider implements EventProvider {
  readonly source = 'ticketmaster' as const;
  private readonly requestFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private tail: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;
  private failures = 0;
  private openUntil = 0;
  private disabledByAuth = false;

  constructor(private readonly options: TicketmasterOptions) {
    if (options.enabled && !options.apiKey.trim()) throw new Error('Ticketmaster requires an API key');
    this.requestFetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleepDefault;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  get status() {
    return { enabled: this.options.enabled && !this.disabledByAuth, reason: this.disabledByAuth ? 'Ticketmaster rejected the configured API key (401/403); update credentials and restart.' : undefined };
  }

  private request(path: string, params: URLSearchParams): Promise<any> {
    if (!this.options.enabled || this.disabledByAuth) return Promise.reject(new TicketmasterError('Ticketmaster provider is disabled'));
    if (Date.now() < this.openUntil) return Promise.reject(new TicketmasterError('Ticketmaster circuit is open after repeated failures'));
    params.set('apikey', this.options.apiKey);
    const url = `https://app.ticketmaster.com/discovery/v2/${path}.json?${params}`;
    const run = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const delay = Math.max(0, 500 - (Date.now() - this.lastRequestAt));
        if (delay) await this.sleep(delay);
        this.lastRequestAt = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const response = await this.requestFetch(url, { headers: { accept: 'application/json', 'user-agent': 'Slopify/artist-tours (https://github.com/Ratterbass/slopify)' }, signal: controller.signal, redirect: 'error' });
          if (response.status === 401 || response.status === 403) { this.disabledByAuth = true; throw new TicketmasterError('Ticketmaster rejected the API key; provider disabled.', response.status, true); }
          if (response.status === 429 || response.status >= 500) {
            if (attempt < 2) { await this.sleep((attempt + 1) * 1000 + Math.floor(Math.random() * 250)); continue; }
            throw new TicketmasterError(`Ticketmaster temporarily unavailable (${response.status})`, response.status);
          }
          if (!response.ok) throw new TicketmasterError(`Ticketmaster request failed (${response.status})`, response.status);
          if (!(response.headers.get('content-type') || '').toLowerCase().includes('application/json')) throw new TicketmasterError('Ticketmaster returned a non-JSON response');
          const text = await response.text();
          if (text.length > 2_000_000) throw new TicketmasterError('Ticketmaster response exceeded the size limit');
          this.failures = 0;
          return JSON.parse(text);
        } catch (error) {
          if (error instanceof TicketmasterError && error.disabled) throw error;
          if (attempt === 2) {
            this.failures++;
            if (this.failures >= 3) this.openUntil = Date.now() + 60_000;
            throw error instanceof TicketmasterError ? error : new TicketmasterError('Ticketmaster request failed');
          }
          await this.sleep((attempt + 1) * 1000 + Math.floor(Math.random() * 250));
        } finally { clearTimeout(timer); }
      }
      throw new TicketmasterError('Ticketmaster request failed');
    };
    const queued = this.tail.then(run, run);
    this.tail = queued.then(() => undefined, () => undefined);
    return queued as Promise<any>;
  }

  async searchArtistEvents(search: EventSearch): Promise<EventProviderEvent[]> {
    if (!this.options.enabled || this.disabledByAuth) throw new TicketmasterError('Ticketmaster provider is disabled');
    if (!search.artistName.trim() || search.artistName.length > 200) throw new TicketmasterError('Invalid artist name');
    let attractionId = search.providerArtistId;
    if (!attractionId) {
      if (!search.artistMbid) return [];
      const params = new URLSearchParams({ keyword: search.artistName, size: '20' });
      const found = await this.request('attractions', params);
      const candidates = found?._embedded?.attractions;
      if (!Array.isArray(candidates)) return [];
      const match = candidates.find((candidate: any) => {
        if (!exactName(str(candidate?.name), search.artistName)) return false;
        const links = candidate?.externalLinks;
        const urls = Object.values(links && typeof links === 'object' ? links : {}).flatMap((value: any) => Array.isArray(value) ? value : []);
        return urls.some((entry: any) => mbidFromUrl(str(entry?.url)) === search.artistMbid?.toLowerCase());
      });
      attractionId = str(match?.id) || undefined;
    }
    if (!attractionId) return [];
    const params = new URLSearchParams({ attractionId, classificationName: 'music', sort: 'date,asc', size: '100' });
    if (search.countryCode) params.set('countryCode', search.countryCode.toUpperCase());
    if (search.city) params.set('city', search.city);
    if (search.latitude !== undefined && search.longitude !== undefined) {
      params.set('latlong', `${search.latitude},${search.longitude}`);
      params.set('radius', '100');
      params.set('unit', 'km');
    }
    if (search.startAt) params.set('startDateTime', search.startAt);
    const result = await this.request('events', params);
    const events = result?._embedded?.events;
    if (!Array.isArray(events)) return [];
    return events.flatMap((e: any) => {
      const id = str(e?.id), eventUrl = str(e?.url), start = e?.dates?.start, venue = e?._embedded?.venues?.[0];
      const startsAt = str(start?.dateTime) || (start?.localDate ? `${start.localDate}T${str(start.localTime) || '00:00:00'}` : '');
      const nameConfirmed = (e?._embedded?.attractions || []).some((a: any) => str(a?.id) === attractionId && exactName(str(a?.name), search.artistName));
      if (!id || !/^https:\/\//i.test(eventUrl) || !startsAt || !str(venue?.name) || !nameConfirmed) return [];
      const links: { url: string; source: 'ticketmaster' }[] = [];
      if (/^https:\/\//i.test(eventUrl)) links.push({ url: eventUrl, source: 'ticketmaster' });
      const status = str(e?.dates?.status?.code).toLowerCase();
      const codes: Record<string, EventProviderEvent['status']> = { onsale: 'on_sale', offsale: 'sold_out', cancelled: 'cancelled', postponed: 'postponed', rescheduled: 'postponed' };
      return [{ id, artistId: search.artistId, startsAt, timezone: str(venue?.timezone) || undefined, venue: str(venue.name),
        city: str(venue?.city?.name) || undefined, region: str(venue?.state?.stateCode || venue?.state?.name) || undefined,
        country: str(venue?.country?.countryCode || venue?.country?.name) || undefined,
        latitude: num(venue?.location?.latitude), longitude: num(venue?.location?.longitude), status: codes[status] || 'unknown',
        ticketLinks: links, eventUrl, source: 'ticketmaster' as const, attribution: 'Ticketmaster' }];
    });
  }
}
