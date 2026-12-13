export type EventSource = 'ticketmaster' | 'bandsintown';

export type EventProviderEvent = {
  id: string;
  artistId: string;
  startsAt: string;
  timezone?: string;
  venue: string;
  city?: string;
  region?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
  status?: 'on_sale' | 'sold_out' | 'cancelled' | 'postponed' | 'unknown';
  ticketLinks: { url: string; source: EventSource }[];
  eventUrl: string;
  source: EventSource;
  attribution: string;
  attributions?: { source: EventSource; label: string }[];
  sources?: EventSource[];
};

export type EventSearch = {
  artistId: string;
  artistName: string;
  providerArtistId?: string;
  artistMbid?: string;
  countryCode?: string;
  city?: string;
  latitude?: number;
  longitude?: number;
  startAt?: string;
};

export interface EventProvider {
  readonly source: EventSource;
  readonly status: { enabled: boolean; reason?: string };
  searchArtistEvents(search: EventSearch): Promise<EventProviderEvent[]>;
}

const norm = (value: string | undefined) => (value || '').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const richness = (e: EventProviderEvent) => [e.city, e.region, e.country, e.latitude, e.longitude, e.timezone, e.status && e.status !== 'unknown'].filter(Boolean).length;

/** Deduplicate only matching artist/date/venue/city records; keep every source
 * visibly attributed and keep its own ticket URLs tagged with that source. */
export function mergeProviderEvents(events: EventProviderEvent[]): EventProviderEvent[] {
  const grouped = new Map<string, EventProviderEvent>();
  for (const event of events) {
    const date = event.startsAt.slice(0, 10);
    const key = [event.artistId, date, norm(event.venue), norm(event.city)].join('|');
    const prior = grouped.get(key);
    if (!prior) {
      grouped.set(key, { ...event, sources: [event.source], attributions: [{ source: event.source, label: event.attribution }] });
      continue;
    }
    const preferred = richness(event) > richness(prior) ? event : prior;
    const attributions = [...(prior.attributions || [{ source: prior.source, label: prior.attribution }]), ...(event.attributions || [{ source: event.source, label: event.attribution }])];
    const uniqueAttributions = [...new Map(attributions.map((a) => [a.source, a])).values()];
    const sources = [...new Set([...(prior.sources || [prior.source]), ...(event.sources || [event.source])])];
    const links = [...new Map([...prior.ticketLinks, ...event.ticketLinks].map((link) => [`${link.source}|${link.url}`, link])).values()];
    grouped.set(key, { ...preferred, ticketLinks: links, sources, attributions: uniqueAttributions });
  }
  return [...grouped.values()].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}
