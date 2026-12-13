# Artist information and tour dates

## Repository findings (2026-12-13)

- The catalog uses stable internal artist IDs in `artists`; tracks retain display
  credits (`artists`, `artist`, `album_artist`) and `artist_ids` JSON. Albums have
  one primary `artist_id` plus the original album-artist credit. Users already
  have `artist_follows`, track `likes`, and `album_likes`; “like artist” is the
  artist-follow row, exposed by the existing social endpoints.
- The scanner reads recording, album, and release-group MusicBrainz IDs from
  tags, but no artist MBID is currently persisted. `tracks.mbid` is the recording
  ID. Artist identity therefore needs a new nullable artist MBID field populated
  from artist tags when available, with an explicit match state and admin
  override. Do not confuse release/recording MBIDs with artist MBIDs.
- `GET /api/artists` and `/api/artists/:id` are the shared artist API. Artist
  detail currently returns followed state, albums, appearances, and tracks.
  Web detail is hosted by `web/src/components/Library.jsx`; native detail is in
  `ios/Slopify/Features/Detail/ArtistView.swift` and
  `android/.../features/detail/DetailArtistPage.kt`. Home sections are assembled
  independently in web `Home.jsx`, iOS `HomeView.swift`, and Android
  `HomeScreens.kt`. Native detail/home caches are local and scoped to the signed
  in account; offline download models already exist. Server schedules live in
  `tasks.ts`, configuration is centralized in `config.ts`, and migrations are
  ordered SQL in `db.ts`.
- Current home screens are backed by authenticated Slopify APIs; there is no
  artist biography, tour-date, concerts, or region settings API. No browser-side
  third-party API usage should be added.

## Provider findings and constraints

### Ticketmaster Discovery API

The API requires a developer API key in `apikey`; the current Discovery API docs
state a default quota of 5,000 calls/day and 5 requests/second, while the FAQ
currently states 5,000/day but 2 requests/second. Until Ticketmaster clarifies
the inconsistency for a specific key, implement the safer 2 requests/second and
5,000/day ceiling. Docs describe coverage across 25+ markets, with coverage
varying by ticketing partners; it cannot represent every small venue or gig.
Event/attraction search is public-key access, but affiliate links/tracking require
separate affiliate enrollment and must not be fabricated. Preserve provider
ticket URLs, attribute Ticketmaster data, and link back. Source: [FAQ](https://developer.ticketmaster.com/support/faq/),
[Discovery API](https://developer.ticketmaster.com/products-and-docs/apis/discovery/v2/),
[Getting Started](https://developer.ticketmaster.com/products-and-docs/apis/getting-started/).
The current [General API Terms](https://developer.ticketmaster.com/support/terms-of-use/)
permit caching/storing Event Content only for reasonable periods to provide the
service; they also require removing content within 24 hours after an owner
requests removal. The planned event cache uses a short bounded TTL (12 hours
initially) and must support provider/admin removal invalidation. The terms also
require a privacy-policy disclosure about collection, use, storage and disclosure
of visitor data. Do not retain ticket inventory or prices as durable facts.

### Bandsintown

The current API docs describe artist information and events at
`https://rest.bandsintown.com/artists/{artist}/` and
`/artists/{artist}/events/`, with `app_id`. The artist-info endpoint accepts a
name, `id_{id}`, or `fbid_{id}`. The documented event/artist/ticket links contain
`app_id`, `came_from`, and UTM parameters and must be retained exactly. The API
docs describe event date/time, venue/location, offers/ticket links, lineup,
description/title and event page URL; the artist response includes an artist URL,
photo URL and follower count. The documentation reviewed does not establish a
reliable MusicBrainz artist ID field. Do not match by name alone; do not treat
follower/event counts as proof of identity.

The API access help page says API keys are linked to one artist unless authorized
otherwise, and use outside artists/their teams is disallowed unless specifically
approved. Platforms working with multiple artists must submit an access request;
Bandsintown says it does not accept personal or educational project requests and
does not provide public keys. Its Data Applications Terms (last updated
2019-02-25) grant a limited, revocable, non-transferable license for display on
the operator's own website(s), prohibit redistribution/retransmission outside
that permission, permit session-based API-result caching only if Bandsintown is
notified and cached content is updated/removed as metadata changes, reserve
discretionary quotas, require attribution, prohibit indistinguishable aggregation
with third-party content, and reserve the right to terminate access and require
deletion of cached data. Terms also reserve the right to impose fees. The current
API docs give no numeric request quota. An admin must obtain written authorization
covering Slopify's actual self-hosted web/native-client use and the specific
artists, retain any scope/expiry, and notify Bandsintown about session caching
before enabling the adapter. An app ID by itself is not authorization.

Accordingly, Bandsintown is disabled by default and cannot supply persistent
database cache rows, public/share/iCal/export/integration data, or cross-source
merged records unless the administrator has written permission for those exact
uses. If enabled under permission limited to a set of artists, configure an
artist allowlist; unlisted artists are never queried. Keep the provider's source
distinct in the UI with prominent attribution and preserve original URLs byte for
byte. Provide admin acknowledgement as an additional guard, not as a substitute
for permission. Sources: [API documentation](https://help.artists.bandsintown.com/en/articles/9186477-api-documentation),
[API access and app ID](https://help.artists.bandsintown.com/en/articles/7053475-what-is-the-bandsintown-api),
[Data Applications Terms](https://new-corp.squarespace.com/data-applications-terms),
[main Terms of Use](https://corp.bandsintown.com/terms),
[API usage guidance](https://help.artists.bandsintown.com/en/articles/13142424-optimizing-api-usage).

### Other sources and identity

- MusicBrainz provides artist MBIDs, aliases, life-span, area, genres and URL
  relationships. Its current rules require a descriptive User-Agent and at most
  one request/second per source IP on average; it advises against periodic polling
  for changes. Make low-volume, jittered lookups and cache only data whose source
  terms permit caching. [API](https://musicbrainz.org/doc/MusicBrainz_API),
  [rate limits](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting).
- Wikipedia/Wikidata can provide language-specific descriptions and structured
  facts. Wikipedia text requires CC BY-SA-compatible reuse and attribution/link to
  the article and license; sanitize and render as plain text. The Wikimedia API
  policy requires compliant attribution and a meaningful User-Agent. For images,
  use Wikimedia Commons only after checking each media file's own license and
  attribution; no hotlinking or unverified rights. [Wikimedia API policy](https://www.mediawiki.org/wiki/Wikimedia_APIs/Access_policy),
  [REST policies](https://www.mediawiki.org/wiki/API:REST_API/Policies).
- Songkick's current developer site remains public, but its API key request path
  does not expose a working application process in the reviewed page; do not build
  against it. Setlist.fm is a historical setlist source, not a suitable upcoming
  events source, so it is excluded from this feature.
- Open-Meteo's geocoding service is a candidate for coarse city lookup, subject to
  its current usage terms at implementation time. Store only country/city or
  city-level rounded coordinates, never location history. No browser geolocation
  is requested unless the user explicitly opts in.

## Proposed implementation

1. Add provider contracts for artist profiles and events, with fixed-host HTTP,
   timeouts, response-size limits, a per-provider serialized rate gate, retries
   with jitter/backoff, circuit breaking, and fixture providers for deterministic
   tests. Startup toggles default off. Secrets use env and `_FILE` forms.
2. Extend artist metadata with nullable artist MBID and provider IDs/match state.
   Prefer tagged artist MBIDs. Otherwise use conservative MusicBrainz matching;
   ambiguous/common names remain unmatched until corroborated or admin-overridden.
   Never display low-confidence profiles or attach events solely by a fuzzy name.
3. Keep licensed profile fields with source/license/attribution. Cache provider
   data according to its actual terms; generic durable cache is suitable only
   where terms allow it. Bandsintown needs a separate ephemeral/session response
   path until written permission explicitly allows persistent caching. Tour-event
   data from sources that permit it can use SQLite TTLs and stale-while-revalidate.
4. Compute tracked artists per user from followed artists, liked tracks, and
   liked albums; exclude placeholder artists and default featured credits off.
   Fetch only tracked artists and aggregate results per user after applying their
   private region/radius/mute settings. Global refreshes are jittered, bounded by
   provider quotas, and never happen on page views.
5. Add authenticated APIs for artist profile, artist dates, per-user upcoming
   concerts/settings and admin provider/matching/refresh controls. Validate ticket
   destinations as HTTPS. Never expose private location, external API keys, or
   provider raw data through share/public routes.
6. Add web and native views progressively. Home section states: disabled, missing
   region, empty, populated and stale; artist profile adds bio/facts/links and
   dates. Native clients load local cache first and respect offline mode.

## Feasibility and risks

The core feature is feasible, but event completeness is limited by provider
coverage and identity matching. Ticketmaster can be used after the admin supplies
a key and accepts its terms; it will miss small independent shows. Bandsintown
adapter code can be permission-gated, but its default artist-only key and
session-cache/redistribution restrictions make a general Slopify integration
unavailable absent written authorization. In particular, ordinary persistent
event caching and exposing those records to native apps are not assumed licensed.
Do not silently enable or persist that data. Artist images are omitted unless
license and attribution are verified. No paid developer account is required for
the server feature.

Privacy boundary: provider calls originate from the server and include only the
minimum artist identifiers and a coarse location/query when needed. They never
include Slopify usernames, account IDs, listening history, exact location, client
IP, or tokens. Per-user settings and location remain server-side and isolated.

## Open design decision recorded for implementation

Where a provider's terms permit only session caching, that provider must use an
ephemeral cache and may not populate a persistent `tour_events` table. Any
requested feature that needs persistence, redistribution to other app clients, or
combination with another provider requires written provider authorization first.
For Bandsintown, the explicit permission acknowledgement is required at runtime,
but is not a legal grant by itself.
