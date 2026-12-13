# Artist information and concerts

Artist information and tour dates are disabled by default. Server APIs,
conservative identity matching, an attributed TTL cache and a scheduled refresh
are implemented. Web and Android/iOS clients show artist profiles, tour dates,
and the per-user upcoming-concert feed. Providers run only on the server;
clients do not call them.

## Provider setup

Set `ARTIST_INFO_ENABLED=1` and/or `TOURS_ENABLED=1` only after configuring the
relevant providers. `TICKETMASTER_ENABLED=1` requires a private developer key in
`TICKETMASTER_API_KEY` or `TICKETMASTER_API_KEY_FILE`. Do not add credentials to
compose examples, logs, screenshots or the public repository. Ticketmaster's
current Discovery API page reports 5 requests/second and 5,000/day, while its FAQ
reports 2 requests/second and 5,000/day. Slopify uses 2 requests/second until
Ticketmaster confirms the quota for the particular key. Coverage varies by
market and ticketing partner; local gigs and small independent venues can be
missing. Ticketmaster attribution is shown with its results and returned links
are retained without adding affiliate parameters.
Ticketmaster's API terms allow Event Content storage only for a reasonable
period to provide the service and require removal within 24 hours of an owner
request. Slopify caps Ticketmaster event rows at 24 hours, offers admin cache
invalidation, and does not retain ticket inventory/pricing as durable data.

### Bandsintown: explicit written permission required

The provider ships disabled. Its current help page says artist/team API keys
are linked to one artist unless Bandsintown authorizes otherwise; broader
platform use requires an API access request, and the service says it does not
accept personal/educational project requests or provide public keys. An app ID
does not grant permission to use data for a Slopify instance. Before enabling,
the operator must obtain written approval that covers the Slopify application,
the requested artists, display in the self-hosted web and native clients, and
the required data handling. If permission is restricted to certain artists,
set `BANDSINTOWN_ARTIST_ALLOWLIST` with those Slopify artist IDs or canonical
names. The provider will refuse other artists.

Configuration requires all three conditions:

- `BANDSINTOWN_ENABLED=1`
- `BANDSINTOWN_APP_ID` or `BANDSINTOWN_APP_ID_FILE`
- `BANDSINTOWN_PERMISSION_ACKNOWLEDGED=1`

The admin page states: **“Bandsintown access requires approval from
Bandsintown; you confirm you have it.”** This is an operator attestation, not a
permission grant. A missing app ID or acknowledgement prevents startup when the
provider is enabled. A rejected app ID (401/403) disables its provider instance
and reports the failure. The server never logs the app ID.

Bandsintown's Data Applications Terms (last updated 2019-02-25) permit
session-based caching only if Bandsintown is notified and cached material is
updated when applicable metadata changes. They prohibit transfer, redistribution
or retransmission outside the granted use, reserve discretion over request
quotas, require attribution, prohibit indistinguishable aggregation with other
providers, and reserve the right to require cached data deletion and to impose
fees. No numeric API rate limit is published in the reviewed docs. Slopify
serializes calls at one request/second and stores results for no more than 12
hours. Enable the provider only when written permission expressly permits the
specific cache and web/native-client display; notify Bandsintown about any
session caching it requires. Acknowledgement alone does not grant those rights.
Merged events preserve source-specific attribution and each provider's original
ticket link. Bandsintown material is returned only through authenticated
artist/tour endpoints and is excluded from public shares, exports, calendar feeds
and third-party integrations. Returned URLs are preserved exactly, including
`app_id`, `came_from`, and UTM parameters. Provider results must remain clearly
attributed and distinguishable.

Admin controls are available under `/api/admin/status` and the **Artist
information and concerts** settings panel. Admins can trigger a refresh, clear
event/profile caches, and manually link or unlink a MusicBrainz or Bandsintown
identity. Manual links are marked `manual`; they must be based on an operator's
own verification. The status panel exposes counts/timestamps and disabled
provider reasons, never credentials or user locations. Endpoints:

- `GET /api/me/tours/settings`, `PUT /api/me/tours/settings`
- `GET /api/me/tours/tracked-artists`, `GET /api/me/tours/upcoming`
- `PUT|DELETE /api/me/tours/mutes/:artistId`
- `GET /api/artists/:id/profile`, `GET /api/artists/:id/tours`
- `PUT /api/admin/artists/:id/match`
- `GET /api/admin/artists/unmatched?q=&limit=` (admin only; maximum 100 items)
- `POST /api/admin/artist-tours/cache/clear`, `POST /api/admin/artist-tours/refresh`

Profile, artist-tour and upcoming-tour GET responses include a content ETag and
support `If-None-Match` with a 304 response. Authenticated endpoints use the
server's normal per-client `RATE_MAX` limit. Public share routes continue to
return only share-scoped library content and never include artist profiles,
concert preferences, venue coordinates, or provider data.

## Identity and privacy

Artist IDs inside Slopify are stable catalog IDs, not MusicBrainz IDs. The
scanner stores artist MBIDs from file tags when available, then background
matching uses album context and conservative MusicBrainz scores. Ambiguous names
stay unmatched until corroborated or manually confirmed; fuzzy matches are not
displayed as facts. Bandsintown's
documented artist endpoint identifies by name, Bandsintown ID or Facebook page
ID, and its reviewed schema does not establish an MBID field, so the adapter
does not accept an exact-name response as a high-confidence identity.

Provider calls contain only artist identity and, where needed, a coarse region.
They do not contain usernames, account IDs, listening history, exact location,
client IPs or auth tokens. Location preferences are private to each user and
should store country/city or city-level rounded coordinates, not location
history. Wikipedia text must retain article/license attribution (CC BY-SA), be
sanitized to plain text, and link to its source. Commons images require checking
the individual media license and showing its required attribution.

## Availability and limitations

Ticketmaster is the first generally usable event source after an admin supplies
its key. Upcoming events are aggregated only for artists followed or liked by
the current user; per-user country/city or rounded coordinates, radius, and
mutes are applied server-side. The location settings are private and are not
included in logs or admin status. Native Settings › Concerts lets users set a
city or country, opt into worldwide events, choose followed/liked artist
sources, and mute individual artists. The city or country is sent only to
Slopify's own server and filtered there. Native detail/home pages use cached
data and do not refresh it while offline; the home concert shelf is hidden
offline because it is a server-filtered feed. Geocoding and richer native
stale/error refresh states remain future work.
Bandsintown use is limited to written permission and is not assumed to be
available for personal instances. Songkick does not currently expose an
actionable public API key request flow. Setlist.fm is for historical setlists,
not upcoming events. Artist biographies and images are omitted when their
license/attribution cannot be established.

## Source references

- [Ticketmaster FAQ](https://developer.ticketmaster.com/support/faq/)
- [Ticketmaster Discovery API](https://developer.ticketmaster.com/products-and-docs/apis/discovery/v2/)
- [Bandsintown API documentation](https://help.artists.bandsintown.com/en/articles/9186477-api-documentation)
- [Bandsintown API access and app ID](https://help.artists.bandsintown.com/en/articles/7053475-what-is-the-bandsintown-api)
- [Bandsintown Data Applications Terms](https://new-corp.squarespace.com/data-applications-terms)
- [Bandsintown Terms of Use](https://corp.bandsintown.com/terms)
- [Bandsintown API usage guidance](https://help.artists.bandsintown.com/en/articles/13142424-optimizing-api-usage)
- [MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API)
- [MusicBrainz rate limiting](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting)
- [Wikimedia API policies](https://www.mediawiki.org/wiki/Wikimedia_APIs/Access_policy)
