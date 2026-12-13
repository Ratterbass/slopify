import type { EventProvider, EventSearch, EventProviderEvent } from './eventProviders.js';

/** Bandsintown's artist-owned API. Use only after the instance operator has
 * obtained written permission for this application and the requested artists. */
export type BandsintownOptions = {
  enabled: boolean;
  appId: string;
  permissionAcknowledged: boolean;
  artistAllowlist?: string[];
  fetch?: typeof fetch;
  userAgent?: string;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export type BandsintownArtist = {
  id: string;
  name: string;
  url?: string;
  imageUrl?: string;
  followerCount?: number;
  confidence: number;
  source: 'bandsintown';
};

export type BandsintownEvent = {
  id: string;
  artistId: string;
  startsAt: string;
  venue: string;
  city?: string;
  region?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
  eventUrl: string;
  ticketUrls: string[];
  source: 'bandsintown';
  attribution: 'Bandsintown';
};

export class BandsintownError extends Error {
  constructor(message: string, readonly status?: number, readonly disabled = false) { super(message); }
}
const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const trim = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const finite = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const urlPath = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export class BandsintownProvider implements EventProvider {
  readonly source = 'bandsintown' as const;
  private readonly requestFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private tail: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;
  private failures = 0;
  private openUntil = 0;
  private disabledByAuth = false;

  constructor(private readonly options: BandsintownOptions) {
    if (options.enabled && (!options.appId.trim() || !options.permissionAcknowledged)) {
      throw new Error('Bandsintown requires an app_id and explicit acknowledgement of written permission');
    }
    this.requestFetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleepDefault;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  get status() {
    return { enabled: this.options.enabled && !this.disabledByAuth, reason: this.disabledByAuth ? 'Bandsintown rejected the configured app_id (401/403); update credentials and restart.' : undefined };
  }

  private ensureAllowed(name: string, ids: string[] = []) {
    if (!this.options.enabled || this.disabledByAuth) throw new BandsintownError('Bandsintown provider is disabled');
    const allow = this.options.artistAllowlist ?? [];
    const keys = [name, ...ids].map((x) => x.toLocaleLowerCase());
    if (allow.length && !allow.some((item) => keys.includes(item.toLocaleLowerCase()))) {
      throw new BandsintownError('Artist is outside the configured Bandsintown permission allowlist');
    }
  }

  private async request<T>(path: string): Promise<T> {
    if (Date.now() < this.openUntil) throw new BandsintownError('Bandsintown circuit is open after repeated failures');
    const run = async () => {
      const maxAttempts = 3;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        // The API publishes no numeric quota; one call/second is a conservative
        // ceiling for an artist-scoped service and prevents bursty catalog walks.
        const pacing = Math.max(0, 1000 - (Date.now() - this.lastRequestAt));
        if (pacing) await this.sleep(pacing);
        this.lastRequestAt = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const response = await this.requestFetch(`https://rest.bandsintown.com${path}`, {
            headers: { accept: 'application/json', 'user-agent': this.options.userAgent ?? 'Slopify/artist-tours (https://github.com/Ratterbass/slopify)' },
            signal: controller.signal,
            redirect: 'error',
          });
          if (response.status === 401 || response.status === 403) {
            this.disabledByAuth = true;
            throw new BandsintownError('Bandsintown rejected the configured app_id; provider disabled.', response.status, true);
          }
          if (response.status === 404) throw new BandsintownError('Bandsintown artist not found', 404);
          if (response.status === 429 || response.status >= 500) {
            if (attempt < maxAttempts - 1) { await this.sleep((attempt + 1) * 1000 + Math.floor(Math.random() * 250)); continue; }
            throw new BandsintownError(`Bandsintown temporarily unavailable (${response.status})`, response.status);
          }
          if (!response.ok) throw new BandsintownError(`Bandsintown request failed (${response.status})`, response.status);
          const type = response.headers.get('content-type') || '';
          if (!type.toLowerCase().includes('application/json')) throw new BandsintownError('Bandsintown returned a non-JSON response');
          const body = await response.text();
          if (body.length > 2_000_000) throw new BandsintownError('Bandsintown response exceeded the size limit');
          const value = JSON.parse(body) as T;
          this.failures = 0;
          return value;
        } catch (error) {
          if (error instanceof BandsintownError && (error.status === 404 || error.disabled)) throw error;
          if (attempt === maxAttempts - 1) {
            this.failures++;
            if (this.failures >= 3) this.openUntil = Date.now() + 60_000;
            throw error instanceof BandsintownError ? error : new BandsintownError('Bandsintown request failed');
          }
          await this.sleep((attempt + 1) * 1000 + Math.floor(Math.random() * 250));
        } finally { clearTimeout(timer); }
      }
      throw new BandsintownError('Bandsintown request failed');
    };
    // Serialize all calls per provider instance and therefore per app_id.
    const task = this.tail.then(run, run);
    this.tail = task.then(() => undefined, () => undefined);
    return task as Promise<T>;
  }

  async lookupArtist(name: string, expectedMbid?: string, contextNames: string[] = [], libraryArtistId?: string): Promise<BandsintownArtist> {
    this.ensureAllowed(name, libraryArtistId ? [libraryArtistId] : []);
    if (!name.trim() || name.length > 200) throw new BandsintownError('Invalid artist name');
    const raw = await this.request<any>(`/artists/${urlPath(name)}/?app_id=${encodeURIComponent(this.options.appId)}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BandsintownError('Bandsintown artist response is invalid');
    const id = trim(raw.id), returnedName = trim(raw.name);
    if (!id || !returnedName) throw new BandsintownError('Bandsintown artist response is missing identity fields');
    const exact = returnedName.normalize('NFKC').toLocaleLowerCase() === name.normalize('NFKC').toLocaleLowerCase();
    const returnedMbid = trim(raw.mbid || raw.mbid_id);
    const mbidMatch = !!(expectedMbid && returnedMbid && expectedMbid.toLowerCase() === returnedMbid.toLowerCase());
    // Name-only identity has a deliberately low confidence and cannot be
    // accepted by the common matcher threshold. Album context is corroboration,
    // not proof, because Bandsintown's public response may not expose credits.
    const contextual = contextNames.some((x) => returnedName.toLocaleLowerCase().includes(x.toLocaleLowerCase()) || x.toLocaleLowerCase().includes(returnedName.toLocaleLowerCase()));
    const confidence = mbidMatch ? 1 : exact ? (contextual ? 0.82 : 0.58) : 0.15;
    return {
      id, name: returnedName, url: trim(raw.url) || undefined, imageUrl: trim(raw.image_url) || undefined,
      followerCount: finite(raw.tracker_count), confidence, source: 'bandsintown',
    };
  }

  async events(name: string, confirmedArtistId?: string, libraryArtistId?: string): Promise<BandsintownEvent[]> {
    this.ensureAllowed(name, libraryArtistId ? [libraryArtistId] : []);
    if (!name.trim() || name.length > 200) throw new BandsintownError('Invalid artist name');
    const artistPath = confirmedArtistId ? `id_${urlPath(confirmedArtistId)}` : urlPath(name);
    const raw = await this.request<any>(`/artists/${artistPath}/events/?app_id=${encodeURIComponent(this.options.appId)}&date=upcoming`);
    if (!Array.isArray(raw)) throw new BandsintownError('Bandsintown events response is invalid');
    return raw.flatMap((e: any) => {
      const id = trim(e?.id), eventUrl = trim(e?.url), startsAt = trim(e?.datetime), venue = e?.venue;
      if (!id || !eventUrl || !/^https:\/\//i.test(eventUrl) || !startsAt || !trim(venue?.name)) return [];
      const ticketUrls = Array.isArray(e.offers) ? e.offers.map((offer: any) => trim(offer?.url)).filter((url: string) => /^https:\/\//i.test(url)) : [];
      return [{
        id, artistId: confirmedArtistId || '', startsAt, venue: trim(venue.name), city: trim(venue.city) || undefined,
        region: trim(venue.region) || undefined, country: trim(venue.country) || undefined,
        latitude: finite(Number(venue.latitude)), longitude: finite(Number(venue.longitude)),
        eventUrl, ticketUrls, source: 'bandsintown' as const, attribution: 'Bandsintown' as const,
      }];
    });
  }

  async searchArtistEvents(search: EventSearch): Promise<EventProviderEvent[]> {
    let providerArtistId = search.providerArtistId;
    if (!providerArtistId) {
      const artist = await this.lookupArtist(search.artistName, search.artistMbid, [], search.artistId);
      if (artist.confidence < 0.9) throw new BandsintownError('Bandsintown artist identity needs MusicBrainz corroboration or an admin-confirmed provider ID');
      providerArtistId = artist.id;
    }
    const rows = await this.events(search.artistName, providerArtistId, search.artistId);
    return rows.map((row) => ({
      id: row.id, artistId: search.artistId, startsAt: row.startsAt, venue: row.venue, city: row.city,
      region: row.region, country: row.country, latitude: row.latitude, longitude: row.longitude,
      eventUrl: row.eventUrl, ticketLinks: row.ticketUrls.map((url) => ({ url, source: 'bandsintown' as const })),
      source: 'bandsintown' as const, attribution: 'Bandsintown',
    }));
  }
}
